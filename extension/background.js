const applicationID = "com.irinery.StopEatMyMemory";
const alarmName = "suspend-inactive-tabs";
const tabsById = new Map();
const timers = new Map();
const ready = browser.storage.session.get("tabs").then(({tabs = {}}) => {
    for (const [id, state] of Object.entries(tabs)) tabsById.set(Number(id), state);
});
let scanning = false;

function stateFor(id) {
    if (!tabsById.has(id)) tabsById.set(id, {});
    return tabsById.get(id);
}

function save() {
    return browser.storage.session.set({tabs: Object.fromEntries(tabsById)});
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

async function tabKey(tab) {
    if (!settingsPolicy.domainFor(tab.url)) return null;
    const data = new TextEncoder().encode(tab.url + "\n" + (tab.title ?? ""));
    const hash = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function inventory(tabs) {
    const measurements = new Map();
    const keys = await Promise.all(tabs.map(async (tab) => [tab.id, await tabKey(tab)]));
    const unique = [...new Set(keys.map(([, key]) => key).filter(Boolean))];
    const matches = new Map();
    let snapshot;
    for (let start = 0; start < Math.max(unique.length, 1); start += 128) {
        const result = await bridge("inventory", {keys: unique.slice(start, start + 128)});
        snapshot = result;
        for (const [key, data] of Object.entries(result.matches)) matches.set(key, data);
    }
    for (const [id, key] of keys) {
        if (matches.has(key)) measurements.set(id, matches.get(key));
    }
    return {totalKiB: snapshot.totalKiB, measuredTabs: snapshot.measuredTabs, webTabs: snapshot.webTabs, measurements};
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
    return {
        settings: settingsPolicy.settingsFor(settings),
        totalKiB: metrics?.totalKiB ?? null,
        measuredTabs: metrics?.measuredTabs ?? 0,
        webTabs: metrics?.webTabs ?? 0,
        error,
        tabs: tabs.map((tab) => {
            const state = tabsById.get(tab.id);
            return {
                id: tab.id, title: tab.title,
                domain: settingsPolicy.domainFor(tab.url) ?? settingsPolicy.domainFor(state?.suspension?.url),
                active: tab.active, audible: tab.audible, suspended: state?.suspension?.phase === "suspended",
                backgroundSince: state?.backgroundSince, rssKiB: metrics?.measurements.get(tab.id)?.rssKiB,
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

async function scan() {
    await ready;
    if (scanning) return;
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
                if (state.suspension) scheduleResume(tab.id);
                continue;
            }
            state.backgroundSince ??= now;
        }
        await save();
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
            const suspension = {url: tab.url, phase: "requesting", requestedAt: Date.now()};
            state.suspension = suspension;
            await save();
            try {
                const result = await bridge("suspend", {
                    url: tab.url, title: tab.title ?? "", minimumMiB: elapsed || pressure ? 0 : currentPolicy.memoryMiB,
                    pressure,
                });
                if (result.suspended) total = Math.max(0, total - (result.releasedKiB ?? candidate.rssKiB));
                if (state.suspension !== suspension) continue;
                if (!result.suspended || suspension.committed) forgetSuspension(state);
                else suspension.phase = "suspended";
            } catch (error) {
                // A lost response can happen after the signal. Check Safari's state before treating it as suspended.
                const current = await browser.tabs.get(tab.id).catch(() => null);
                if (state.suspension !== suspension) continue;
                if (current && (current.status === "unloaded" || !current.url)) suspension.phase = "suspended";
                else forgetSuspension(state);
                console.warn(error.message);
            } finally {
                await save();
                const current = await browser.tabs.get(tab.id).catch(() => null);
                if (current?.active && state.suspension) scheduleResume(tab.id);
            }
        }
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
    await save();
    scheduleResume(tabId);
});

browser.tabs.onRemoved.addListener(async (tabId) => {
    await ready;
    clearTimeout(timers.get(tabId));
    timers.delete(tabId);
    tabsById.delete(tabId);
    await save();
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
    await save();
});

browser.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id && sender.id !== browser.runtime.id) return false;
    if (sender.tab && sender.url && sender.url !== browser.runtime.getURL("settings.html")) return false;
    const task = message.type === "dashboard" ? dashboard() :
        message.type === "checkBridge" ? bridge("check") : null;
    if (!task) return false;
    task.then(reply, (error) => reply({ok: false, error: error.message}));
    return true;
});

browser.action.onClicked.addListener(() => {
    browser.runtime.openOptionsPage().catch(console.error);
});

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === alarmName) return scan().catch(console.error);
});

browser.alarms.get(alarmName).then((alarm) => {
    if (!alarm) browser.alarms.create(alarmName, {periodInMinutes: 1});
}).catch(console.error);
