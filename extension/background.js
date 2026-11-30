const bridgeURL = "http://127.0.0.1:39432";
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

async function bridge(path, token, payload) {
    const response = await fetch(bridgeURL + path, {
        method: "POST",
        headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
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
        const candidates = [];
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
            if (!settings?.enabled || !settings.token || state.suspension || tab.audible ||
                tab.status !== "complete" || !pageURL(tab.url)) continue;
            const expired = settings.minutes > 0 && now - state.backgroundSince >= settings.minutes * 60000;
            if (!expired && !(settings.memoryMiB > 0)) continue;
            candidates.push({id: tab.id, url: tab.url, title: tab.title ?? "",
                minimumMiB: expired ? 0 : settings.memoryMiB});
        }
        await save();

        // Only a dispatched request may leave a pending record, even if the helper times out.
        for (const candidate of candidates) {
            const tab = await browser.tabs.get(candidate.id).catch(() => null);
            if (!tab || tab.active || tab.audible || tab.status !== "complete" || tab.url !== candidate.url) continue;
            const state = stateFor(tab.id);
            if (state.suspension) continue;
            const suspension = {url: tab.url, phase: "requesting", requestedAt: Date.now()};
            state.suspension = suspension;
            await save();
            try {
                const result = await bridge("/suspend", settings.token, candidate);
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
    if (sender.tab || message.type !== "checkBridge") return false;
    browser.storage.local.get("settings")
        .then(({settings}) => bridge("/check", settings.token, {}))
        .then(reply, (error) => reply({ok: false, error: error.message}));
    return true;
});

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === alarmName) scan().catch(console.error);
});

browser.alarms.get(alarmName).then((alarm) => {
    if (!alarm) browser.alarms.create(alarmName, {periodInMinutes: 1});
}).catch(console.error);
