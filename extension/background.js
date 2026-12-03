const applicationID = "com.irinery.StopEatMyMemory";
const alarmName = "suspend-inactive-tabs";
const tabsById = new Map();
const timers = new Map();
let savedSnapshot;
let pendingSave = Promise.resolve();
let trackingError;
const ready = browser.storage.session.get(["tabs", "tabState"]).then(({tabs = {}, tabState}) => {
    if (typeof tabState === "string") {
        tabs = JSON.parse(tabState);
        savedSnapshot = tabState;
    }
    for (const [id, state] of Object.entries(tabs)) tabsById.set(Number(id), state);
});
let scanning = false;
let freezing = false;

function stateFor(id) {
    if (!tabsById.has(id)) tabsById.set(id, {});
    return tabsById.get(id);
}

function save() {
    // Keep replacements ASCII so WebKit's byte and character counts agree.
    const snapshot = JSON.stringify(Object.fromEntries(tabsById)).replace(/[^\x20-\x7e]/g, (character) =>
        "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
    const write = pendingSave.then(async () => {
        if (snapshot !== savedSnapshot) {
            await browser.storage.session.set({tabState: snapshot});
            savedSnapshot = snapshot;
        }
        trackingError = undefined;
    });
    pendingSave = write.catch((error) => {
        trackingError = "O Safari recusou salvar o estado das abas.";
        console.warn(error.message);
    });
    return write;
}

function saveTracking() {
    save();
    return pendingSave;
}

function pageURL(url) {
    try {
        const parsed = new URL(url);
        if (!["https:", "http:"].includes(parsed.protocol)) return null;
        parsed.hash = "";
        return parsed.href;
    } catch {
        return null;
    }
}

async function bridge(action, payload = {}) {
    const result = await browser.runtime.sendNativeMessage(applicationID, {...payload, action});
    if (!result || result.ok === false) throw new Error(result?.error ?? "Abra o StopEatMyMemory no Mac.");
    return result;
}

async function measurementKey(value) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function inventory(tabs) {
    const measurements = new Map();
    const keys = await Promise.all(tabs.map(async (tab) => {
        if (!settingsPolicy.domainFor(tab.url)) return [tab.id, []];
        return [tab.id, await Promise.all([
            measurementKey(tab.url + "\n" + (tab.title ?? "")), measurementKey(tab.url),
        ])];
    }));
    const unique = [...new Set(keys.flatMap(([, hashes]) => hashes))];
    const matches = new Map();
    let snapshot;
    for (let start = 0; start < Math.max(unique.length, 1); start += 128) {
        snapshot = await bridge("inventory", {keys: unique.slice(start, start + 128)});
        for (const [key, data] of Object.entries(snapshot.matches)) matches.set(key, data);
    }
    for (const [id, hashes] of keys) {
        const match = hashes.map((hash) => matches.get(hash)).find(Boolean);
        if (match) measurements.set(id, match);
    }
    return {
        totalKiB: snapshot.totalKiB, measuredTabs: snapshot.measuredTabs, webTabs: snapshot.webTabs,
        largestKiB: snapshot.largestKiB, measurements,
    };
}

function largestTab(tabs, metrics) {
    if (!metrics || metrics.totalKiB <= settingsPolicy.limitKiB) return null;
    return tabs.find((tab) => {
        const measurement = metrics.measurements.get(tab.id);
        return measurement && measurement.rssKiB === metrics.largestKiB && measurement.manualEligible;
    }) ?? null;
}

function freezeUnavailable(tab, state, measurement) {
    if (state?.suspension) return "A suspensão já está em andamento ou concluída.";
    if (!pageURL(tab.url)) return "Disponível para páginas web.";
    if (tab.audible) return "A aba está reproduzindo áudio.";
    if (tab.status === "unloaded") return "O Safari já descarregou a aba.";
    if (tab.status !== "complete") return "A aba ainda está carregando.";
    if (!measurement) return "Sem processo WebContent identificado.";
    if (!measurement.manualEligible) return "O Safari não confirmou um processo único pra esta aba.";
    return null;
}

function refusalMessage(reason) {
    switch (reason) {
        case "tab-not-confirmed": return "A aba ou o processo mudou.";
        case "not-webcontent": return "O processo WebContent terminou ou mudou.";
        case "page-not-exclusive": return "O WebKit não confirmou uma página exclusiva.";
        case "check-failed": return "O auxiliar não conseguiu verificar o processo.";
        default: return "O auxiliar não conseguiu suspender a aba.";
    }
}

async function dashboard() {
    await ready;
    const [{settings}, tabs] = await Promise.all([
        browser.storage.local.get("settings"), browser.tabs.query({}),
    ]);
    let metrics;
    let error;
    try {
        metrics = await inventory(tabs);
    } catch (failure) {
        error = failure.message;
    }
    const largest = largestTab(tabs, metrics);
    return {
        settings: settingsPolicy.settingsFor(settings),
        largest: largest ? {id: largest.id, title: largest.title, rssKiB: metrics.largestKiB, active: largest.active} : null,
        totalKiB: metrics?.totalKiB ?? null,
        measuredTabs: metrics?.measuredTabs ?? 0,
        webTabs: metrics?.webTabs ?? 0,
        error, trackingError,
        tabs: tabs.map((tab) => {
            const state = tabsById.get(tab.id);
            const measurement = metrics?.measurements.get(tab.id);
            const freezeReason = freezeUnavailable(tab, state, measurement);
            return {
                id: tab.id, title: tab.title,
                domain: settingsPolicy.domainFor(tab.url) ?? settingsPolicy.domainFor(state?.suspension?.url),
                active: tab.active, audible: tab.audible, suspended: state?.suspension?.phase === "suspended",
                backgroundSince: state?.backgroundSince, rssKiB: measurement?.rssKiB,
                freezeReason, freezePID: freezeReason ? undefined : measurement.pid,
                automaticReason: state?.automaticRefusal?.url === tab.url ? state.automaticRefusal.message : undefined,
            };
        }),
    };
}

function forgetSuspension(state) {
    delete state.suspension;
}

function scheduleResume(tabId, delay = 1800) {
    if (timers.has(tabId)) return;
    timers.set(tabId, setTimeout(() => {
        timers.delete(tabId);
        resume(tabId).catch(console.error);
    }, delay));
}

async function resume(tabId) {
    await ready;
    const state = tabsById.get(tabId);
    const suspension = state?.suspension;
    if (!suspension || suspension.phase === "requesting") return;

    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab?.active || state.suspension !== suspension) return;
    const url = pageURL(tab.url);
    if (suspension.committed || (url && url !== pageURL(suspension.url))) {
        forgetSuspension(state);
        await save();
        return;
    }
    if (tab.status === "loading") {
        scheduleResume(tabId);
        return;
    }
    if (suspension.phase === "reloading" && Date.now() - suspension.reloadedAt < 10000) {
        scheduleResume(tabId, 10000 - (Date.now() - suspension.reloadedAt));
        return;
    }

    suspension.phase = "reloading";
    suspension.reloadedAt = Date.now();
    await save();
    const current = await browser.tabs.get(tabId).catch(() => null);
    if (!current?.active || state.suspension !== suspension) return;
    if (current.status === "loading") {
        scheduleResume(tabId);
        return;
    }
    try {
        if (current.url === suspension.url) await browser.tabs.reload(tabId);
        else if (!current.url || current.url === "about:blank") await browser.tabs.update(tabId, {url: suspension.url});
        else if (pageURL(current.url) === pageURL(suspension.url)) await browser.tabs.reload(tabId);
        else forgetSuspension(state);
        if (state.suspension === suspension) scheduleResume(tabId, 10000);
    } catch (error) {
        suspension.phase = "suspended";
        throw error;
    } finally {
        await save();
    }
}

async function requestSuspension(tab, options) {
    const state = stateFor(tab.id);
    if (state.suspension) return {suspended: false};
    const suspension = {url: tab.url, phase: "requesting", requestedAt: Date.now()};
    state.suspension = suspension;
    try {
        await save();
    } catch {
        if (state.suspension === suspension) forgetSuspension(state);
        throw new Error("O Safari recusou salvar os dados de reativação desta aba.");
    }
    try {
        const result = await bridge("suspend", {url: tab.url, title: tab.title ?? "", ...options});
        if (state.suspension === suspension) {
            if (!result.suspended || suspension.committed) forgetSuspension(state);
            else suspension.phase = "suspended";
        }
        return result;
    } catch (error) {
        // The reply may be lost after the signal.
        const current = await browser.tabs.get(tab.id).catch(() => null);
        if (state.suspension === suspension) {
            if (current && (current.status === "unloaded" || !current.url)) suspension.phase = "suspended";
            else forgetSuspension(state);
        }
        throw error;
    } finally {
        await saveTracking();
        const current = await browser.tabs.get(tab.id).catch(() => null);
        if (current?.active && state.suspension) scheduleResume(tab.id);
    }
}

async function freezeTab(expectedId, {largest = false, expectedPID} = {}) {
    await ready;
    if (scanning || freezing) throw new Error("Verificação em andamento. Tente novamente.");
    freezing = true;
    let target;
    let alternative;
    let suspended = false;
    try {
        const tabs = await browser.tabs.query({});
        const metrics = await inventory(tabs);
        target = largest ? largestTab(tabs, metrics) : tabs.find((tab) => tab.id === expectedId);
        if (!target || target.id !== expectedId) throw new Error(largest
            ? "A aba com maior uso mudou. Atualize o painel." : "A aba mudou. Atualize o painel.");
        const current = await browser.tabs.get(target.id).catch(() => null);
        if (!current || current.url !== target.url || stateFor(target.id).suspension) {
            throw new Error("A aba mudou. Atualize o painel.");
        }
        const measurement = metrics.measurements.get(target.id);
        const unavailable = freezeUnavailable(current, stateFor(target.id), measurement);
        if (unavailable) throw new Error(unavailable);
        if (expectedPID !== undefined && expectedPID !== measurement.pid) {
            throw new Error("O processo da aba mudou. Atualize o painel.");
        }
        if (current.active) {
            const peers = await browser.tabs.query({windowId: target.windowId});
            const next = peers.find((tab) => tab.id !== target.id && tab.status !== "unloaded" &&
                !tabsById.get(tab.id)?.suspension);
            alternative = next ? await browser.tabs.update(next.id, {active: true})
                : await browser.tabs.create({windowId: target.windowId, active: true, url: "about:blank"});
        }
        const background = await browser.tabs.get(target.id).catch(() => null);
        if (!background || background.active || background.url !== target.url || background.audible ||
            background.status !== "complete") {
            throw new Error("A aba não ficou em segundo plano.");
        }
        const result = await requestSuspension(background, {
            minimumMiB: 0, expectedPID: measurement.pid,
        });
        suspended = result.suspended;
        if (!suspended) throw new Error(refusalMessage(result.reason));
        return {ok: true};
    } finally {
        try {
            if (alternative && target && !suspended && !tabsById.get(target.id)?.suspension) {
                const [current, fallback] = await Promise.all([
                    browser.tabs.get(target.id).catch(() => null), browser.tabs.get(alternative.id).catch(() => null),
                ]);
                if (current?.url === target.url && fallback?.active) await browser.tabs.update(target.id, {active: true});
            }
        } finally {
            freezing = false;
        }
    }
}

async function scan() {
    await ready;
    if (scanning || freezing) return;
    scanning = true;
    try {
        const {settings} = await browser.storage.local.get("settings");
        const tabs = await browser.tabs.query({});
        const now = Date.now();
        const currentIds = new Set(tabs.map((tab) => tab.id));
        for (const id of tabsById.keys()) {
            if (!currentIds.has(id)) tabsById.delete(id);
        }
        for (const tab of tabs) {
            const state = stateFor(tab.id);
            if (state.suspension?.phase === "requesting" && now - state.suspension.requestedAt > 25000) {
                if (state.suspension.committed || (tab.url && tab.status !== "unloaded")) forgetSuspension(state);
                else state.suspension.phase = "suspended";
            }
            if (tab.active) {
                delete state.backgroundSince;
                delete state.automaticRefusal;
                if (state.suspension) scheduleResume(tab.id);
                continue;
            }
            state.backgroundSince ??= now;
        }
        await saveTracking();
        const policy = settingsPolicy.settingsFor(settings);
        if (!policy.enabled) return;

        let snapshot;
        try {
            snapshot = await inventory(tabs);
        } catch (error) {
            console.warn(error.message);
        }
        let total = snapshot?.totalKiB ?? 0;
        const candidates = settingsPolicy.candidates(tabs, tabsById, policy, snapshot?.measurements ?? new Map(), now);
        for (const candidate of candidates) {
            const budgetOnly = !candidate.elapsed && !candidate.legacyLimit;
            if (budgetOnly && (total <= settingsPolicy.limitKiB || !candidate.canSuspend)) continue;

            const tab = await browser.tabs.get(candidate.id).catch(() => null);
            if (!tab || tab.active || tab.audible || tab.status !== "complete" || tab.url !== candidate.url) continue;
            const state = stateFor(tab.id);
            if (state.suspension) continue;
            const {settings: latest} = await browser.storage.local.get("settings");
            const currentPolicy = settingsPolicy.settingsFor(latest);
            const rule = settingsPolicy.ruleFor(currentPolicy, settingsPolicy.domainFor(tab.url));
            if (!currentPolicy.enabled || rule.protected) continue;
            const elapsed = rule.minutes > 0 && Date.now() - (state.backgroundSince ?? Date.now()) >= rule.minutes * 60000;
            const memory = snapshot?.measurements.get(tab.id);
            const legacyEligible = currentPolicy.memoryMiB > 0 && (!memory || memory.rssKiB >= currentPolicy.memoryMiB * 1024);
            const pressure = !elapsed && !legacyEligible;
            if (pressure && (total <= settingsPolicy.limitKiB || !candidate.canSuspend)) continue;
            try {
                const result = await requestSuspension(tab, {
                    minimumMiB: elapsed || pressure ? 0 : currentPolicy.memoryMiB, pressure,
                    expectedPID: memory?.pid,
                });
                if (result.suspended) {
                    delete state.automaticRefusal;
                    total = Math.max(0, total - (result.releasedKiB ?? candidate.rssKiB));
                } else if (result.reason !== "budget-recovered") {
                    state.automaticRefusal = {url: tab.url, message: refusalMessage(result.reason)};
                }
            } catch (error) {
                console.warn(error.message);
            }
        }
        await saveTracking();
    } finally {
        scanning = false;
    }
}

browser.tabs.onActivated.addListener(async ({tabId, windowId}) => {
    await ready;
    const tabs = await browser.tabs.query({windowId});
    const now = Date.now();
    for (const tab of tabs) {
        const state = stateFor(tab.id);
        if (tab.id === tabId) delete state.backgroundSince;
        else state.backgroundSince ??= now;
    }
    scheduleResume(tabId);
    await saveTracking();
});

browser.tabs.onRemoved.addListener(async (tabId) => {
    await ready;
    clearTimeout(timers.get(tabId));
    timers.delete(tabId);
    tabsById.delete(tabId);
    await saveTracking();
});

browser.webNavigation.onCommitted.addListener(async ({tabId, frameId, url}) => {
    if (frameId !== 0 || !pageURL(url)) return;
    await ready;
    const state = tabsById.get(tabId);
    const suspension = state?.suspension;
    if (!suspension) return;
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (state.suspension !== suspension) return;
    if (pageURL(url) !== pageURL(suspension.url)) forgetSuspension(state);
    else if (tab?.active && suspension.phase === "requesting") suspension.committed = true;
    else if (tab?.active) forgetSuspension(state);
    await saveTracking();
});

browser.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id && sender.id !== browser.runtime.id) return false;
    if (sender.tab && sender.url && !["settings.html", "popup.html"].some((page) =>
        sender.url === browser.runtime.getURL(page))) return false;
    const task = message.type === "dashboard" ? dashboard() :
        message.type === "checkBridge" ? bridge("check") :
        message.type === "openSetup" ? bridge("openSetup") :
        message.type === "freezeLargest" && Number.isInteger(message.id) ? freezeTab(message.id, {largest: true}) :
        message.type === "freezeTab" && Number.isInteger(message.id) && Number.isInteger(message.pid)
            ? freezeTab(message.id, {expectedPID: message.pid}) : null;
    if (!task) return false;
    task.then(reply, (error) => reply({ok: false, error: error.message}));
    return true;
});

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === alarmName) return scan().catch(console.error);
});

browser.alarms.get(alarmName).then((alarm) => {
    if (!alarm) browser.alarms.create(alarmName, {periodInMinutes: 1});
}).catch(console.error);
