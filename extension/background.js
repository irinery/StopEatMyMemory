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

async function parkingPort() {
    if (!browser.scripting?.executeScript) return null;
    const result = await bridge("parking").catch(() => null);
    return Number.isInteger(result?.port) && result.port > 0 && result.port <= 65535 ? result.port : null;
}

function parkingKey(url) {
    try {
        const page = new URL(url);
        if (page.protocol === "http:" && ["127.0.0.1", "localhost"].includes(page.hostname) &&
            page.pathname === "/suspended" && !page.search && !page.username && !page.password &&
            /^#[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(page.hash)) {
            return "suspension:" + page.hash.slice(1);
        }
    } catch {
        // A tab can have no visible URL during navigation.
    }
    return null;
}

async function recoverParking(tab) {
    const key = parkingKey(tab?.url);
    if (!key) return;
    const state = stateFor(tab.id);
    if (state.suspension) return;
    const stored = (await browser.storage.local.get(key))[key];
    if (!state.suspension && stored?.parkedURL === tab.url && pageURL(stored.url)) {
        state.suspension = {...stored, phase: "suspended"};
    }
}

async function forgetParking(state, suspension) {
    if (state.suspension !== suspension) return;
    forgetSuspension(state);
    await browser.storage.local.remove(parkingKey(suspension.parkedURL));
}

async function replaceTabPage(tabId, expectedURL, destination, requireHidden) {
    const [frame] = await browser.scripting.executeScript({
        target: {tabId},
        args: [expectedURL, destination, requireHidden],
        func: (expected, destination, requireHidden) => {
            if (location.href !== expected || (requireHidden && document.visibilityState !== "hidden")) return false;
            location.replace(destination);
            return true;
        },
    });
    return frame?.result;
}

async function parkTab(tab, port, automaticRule) {
    const state = stateFor(tab.id);
    if (state.suspension) return {suspended: false};
    const host = new URL(tab.url).hostname === "127.0.0.1" ? "localhost" : "127.0.0.1";
    const hasAccess = await browser.permissions?.contains({origins: [`http://${host}/*`]});
    if (!hasAccess) throw new Error(`O Safari precisa permitir o acesso da extensão a ${host} pra reabrir a aba.`);
    if (state.suspension) return {suspended: false};
    const parkedURL = `http://${host}:${port}/suspended#${crypto.randomUUID()}`;
    const suspension = {url: tab.url, title: tab.title, parkedURL, phase: "requesting", requestedAt: Date.now()};
    state.suspension = suspension;
    let attempted = false;
    try {
        await browser.storage.local.set({[parkingKey(parkedURL)]: suspension});
        await save();
        if (automaticRule) {
            const {settings} = await browser.storage.local.get("settings");
            const policy = settingsPolicy.settingsFor(settings);
            const rule = settingsPolicy.ruleFor(policy, settingsPolicy.domainFor(tab.url));
            if (!policy.enabled || rule.protected || rule.minutes === 0 ||
                Date.now() - (state.backgroundSince ?? Date.now()) < rule.minutes * 60000) {
                return {suspended: false, reason: "rule-changed"};
            }
        }
        const current = await browser.tabs.get(tab.id);
        if (current.active || current.audible || current.status !== "complete" || current.url !== tab.url) {
            return {suspended: false, reason: "tab-not-confirmed"};
        }
        attempted = true;
        if (await replaceTabPage(tab.id, tab.url, parkedURL, true) === false) {
            attempted = false;
            return {suspended: false, reason: "tab-not-confirmed"};
        }
        for (let attempt = 0; attempt < 10; attempt++) {
            if (state.suspension !== suspension) return {suspended: false, reason: "tab-not-confirmed"};
            const observed = await browser.tabs.get(tab.id);
            if (observed.url === parkedURL && observed.status === "complete") {
                suspension.phase = "suspended";
                if (observed.active) scheduleResume(tab.id);
                return {suspended: true, parked: true};
            }
            if (observed.url && observed.url !== tab.url && observed.url !== parkedURL) break;
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return {suspended: false, reason: "parking-pending"};
    } finally {
        if (!attempted) await forgetParking(state, suspension);
        await saveTracking();
    }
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

function freezeUnavailable(tab, state, measurement, canPark) {
    if (state?.suspension) return "A suspensão já está em andamento ou concluída.";
    if (parkingKey(tab.url)) return "Esta aba já está na página de suspensão.";
    if (!pageURL(tab.url)) return "Disponível para páginas web.";
    if (tab.audible) return "A aba está reproduzindo áudio.";
    if (tab.status === "unloaded") return "O Safari já descarregou a aba.";
    if (tab.status !== "complete") return "A aba ainda está carregando.";
    if (canPark) return null;
    if (!measurement) return "Sem processo WebContent identificado.";
    if (!measurement.manualEligible) return "O Safari não confirmou um processo único pra esta aba.";
    return null;
}

function refusalMessage(reason) {
    switch (reason) {
        case "tab-not-confirmed": return "A aba ou o processo mudou.";
        case "not-webcontent": return "O processo WebContent terminou ou mudou.";
        case "page-not-exclusive": return "O WebKit não confirmou uma página exclusiva.";
        case "parking-pending": return "O Safari ainda não confirmou a página de suspensão.";
        case "rule-changed": return "A regra de suspensão desta aba mudou.";
        case "check-failed": return "O auxiliar não conseguiu verificar o processo.";
        default: return "O auxiliar não conseguiu suspender a aba.";
    }
}

async function dashboard() {
    await ready;
    const [{settings}, tabs] = await Promise.all([
        browser.storage.local.get("settings"), browser.tabs.query({}),
    ]);
    const available = parkingPort();
    await Promise.all(tabs.map(recoverParking));
    let metrics;
    let error;
    try {
        metrics = await inventory(tabs);
    } catch (failure) {
        error = failure.message;
    }
    const canPark = await available;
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
            const freezeReason = freezeUnavailable(tab, state, measurement, canPark);
            return {
                id: tab.id, title: state?.suspension?.title ?? tab.title,
                domain: settingsPolicy.domainFor(state?.suspension?.url ?? tab.url),
                active: tab.active, audible: tab.audible, suspended: state?.suspension?.phase === "suspended",
                backgroundSince: state?.backgroundSince, rssKiB: measurement?.rssKiB,
                freezeReason, freezePID: freezeReason ? undefined : measurement?.pid,
                freezeURL: freezeReason ? undefined : tab.url,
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
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab?.active) return;
    await recoverParking(tab);
    const state = tabsById.get(tabId);
    const suspension = state?.suspension;
    if (!suspension || suspension.phase === "requesting") return;
    if (suspension.parkedURL) {
        if (tab.url !== suspension.parkedURL) return;
        if (browser.scripting?.executeScript) {
            const replaced = await replaceTabPage(tabId, suspension.parkedURL, suspension.url, false).catch(() => undefined);
            if (replaced !== undefined) return;
        }
        const current = await browser.tabs.get(tabId).catch(() => null);
        if (!current?.active || current.url !== suspension.parkedURL || state.suspension !== suspension) return;
        await browser.tabs.update(tabId, {url: suspension.url});
        return;
    }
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

async function freezeTab(expectedId, {largest = false, expectedPID, expectedURL} = {}) {
    await ready;
    if (scanning || freezing) throw new Error("Verificação em andamento. Tente novamente.");
    freezing = true;
    let target;
    let alternative;
    let suspended = false;
    try {
        const tabs = await browser.tabs.query({});
        const port = largest ? null : await parkingPort();
        const metrics = await inventory(tabs).catch((error) => {
            if (!port || expectedPID !== undefined) throw error;
            return null;
        });
        target = largest ? largestTab(tabs, metrics) : tabs.find((tab) => tab.id === expectedId);
        if (!target || target.id !== expectedId || (expectedURL !== undefined && target.url !== expectedURL)) throw new Error(largest
            ? "A aba com maior uso mudou. Atualize o painel." : "A aba mudou. Atualize o painel.");
        const current = await browser.tabs.get(target.id).catch(() => null);
        if (!current || current.url !== target.url || stateFor(target.id).suspension) {
            throw new Error("A aba mudou. Atualize o painel.");
        }
        await recoverParking(current);
        const measurement = metrics?.measurements.get(target.id);
        const unavailable = freezeUnavailable(current, stateFor(target.id), measurement, port);
        if (unavailable) throw new Error(unavailable);
        if (expectedPID !== undefined && expectedPID !== measurement?.pid) {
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
        let result;
        if (measurement?.manualEligible) {
            result = await requestSuspension(background, {minimumMiB: 0, expectedPID: measurement.pid});
        }
        if (port && (!result || ["tab-not-confirmed", "page-not-exclusive"].includes(result.reason))) {
            result = await parkTab(background, port, false);
        }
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
            await recoverParking(tab);
            const state = stateFor(tab.id);
            const suspension = state.suspension;
            const expired = suspension?.phase === "requesting" && now - suspension.requestedAt > 25000;
            if (suspension?.parkedURL) {
                if (tab.url === suspension.parkedURL && tab.status === "complete") suspension.phase = "suspended";
                else if (tab.url && tab.url !== suspension.parkedURL && (expired || suspension.phase !== "requesting")) {
                    await forgetParking(state, suspension);
                }
            } else if (expired) {
                if (suspension.committed || (tab.url && tab.status !== "unloaded")) forgetSuspension(state);
                else suspension.phase = "suspended";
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

        const available = parkingPort();
        let snapshot;
        try {
            snapshot = await inventory(tabs);
        } catch (error) {
            console.warn(error.message);
        }
        const port = await available;
        let total = snapshot?.totalKiB ?? 0;
        const candidates = settingsPolicy.candidates(tabs, tabsById, policy, snapshot?.measurements ?? new Map(), now);
        for (const candidate of candidates) {
            const budgetOnly = !candidate.elapsed && !candidate.legacyLimit;
            if (budgetOnly && (total <= settingsPolicy.limitKiB || !candidate.canSuspend)) continue;

            const tab = await browser.tabs.get(candidate.id).catch(() => null);
            if (!tab || tab.active || tab.audible || tab.status !== "complete" || tab.url !== candidate.url ||
                parkingKey(tab.url)) continue;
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
                let result = port && elapsed && !memory ? await parkTab(tab, port, true) : await requestSuspension(tab, {
                    minimumMiB: elapsed || pressure ? 0 : currentPolicy.memoryMiB, pressure,
                    expectedPID: memory?.pid,
                });
                if (port && elapsed && memory && ["tab-not-confirmed", "page-not-exclusive"].includes(result.reason)) {
                    result = await parkTab(tab, port, true);
                }
                if (result.suspended) {
                    delete state.automaticRefusal;
                    total = Math.max(0, total - (result.releasedKiB ?? (result.parked ? 0 : candidate.rssKiB)));
                } else if (result.reason !== "budget-recovered") {
                    state.automaticRefusal = {url: tab.url, message: refusalMessage(result.reason)};
                }
            } catch (error) {
                state.automaticRefusal = {url: tab.url, message: error.message};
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
    const state = tabsById.get(tabId);
    if (state?.suspension?.parkedURL) await forgetParking(state, state.suspension);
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
    if (suspension.parkedURL) {
        if (url === suspension.parkedURL) {
            suspension.phase = "suspended";
            if (tab?.active) scheduleResume(tabId);
        } else if (url !== suspension.url || suspension.phase !== "requesting") {
            await forgetParking(state, suspension);
        }
        await saveTracking();
        return;
    }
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
        message.type === "freezeTab" && Number.isInteger(message.id) &&
            (Number.isInteger(message.pid) || pageURL(message.url))
            ? freezeTab(message.id, {expectedPID: message.pid, expectedURL: message.url}) : null;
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
