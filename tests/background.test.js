const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {webcrypto, createHash} = require("node:crypto");
const test = require("node:test");
const vm = require("node:vm");

const source = ["extension/policy.js", "extension/background.js"].map((path) => readFileSync(path, "utf8")).join("\n");
const url = "https://www.youtube.com/watch?v=example&t=30";

function safari({phase = "suspended", tab = {}, sendNativeMessage, tabList, initialStates, preferences, beforeSave,
    localState = {}, executeScript, beforeLocalSave, loopbackPermission = true} = {}) {
    const registered = {};
    const on = (event) => ({addListener: (listener) => { registered[event] = listener; }});
    const state = {suspension: {url, phase, requestedAt: Date.now()}};
    const calls = [];
    const timers = new Map();
    let sequence = 0;
    let saved;
    const target = {id: 7, windowId: 1, active: true, status: "complete", url, ...tab};
    const list = tabList ?? [target];
    const browser = {
        storage: {
            session: {
                get: async () => ({tabs: initialStates ?? {7: state}}),
                set: async (data) => {
                    await beforeSave?.(data);
                    saved = structuredClone(data.tabs ?? JSON.parse(data.tabState));
                },
            },
            local: {
                get: async (key) => key === "settings" ? {settings: preferences ?? {enabled: true, minutes: 1}}
                    : {[key]: structuredClone(localState[key])},
                set: async (data) => {
                    await beforeLocalSave?.(data);
                    Object.assign(localState, structuredClone(data));
                },
                remove: async (key) => { delete localState[key]; },
            },
        },
        tabs: {
            onActivated: on("activate"),
            onRemoved: on("remove"),
            get: async (id) => list.find((item) => item.id === id),
            query: async () => list,
            reload: async (id) => calls.push(["reload", id]),
            update: async (id, options) => {
                if (!options.active) return calls.push(["update", id, options.url]);
                const selected = list.find((tab) => tab.id === id);
                for (const tab of list) if (tab.windowId === selected.windowId) tab.active = tab.id === id;
                calls.push(["select", id]);
                return selected;
            },
        },
        webNavigation: {onCommitted: on("commit")},
        action: {onClicked: on("action")},
        runtime: {onMessage: on("message"), sendNativeMessage},
        scripting: executeScript && {executeScript},
        permissions: {contains: async () => loopbackPermission},
        alarms: {onAlarm: on("alarm"), get: async () => ({})},
    };
    const context = vm.createContext({
        browser, console, URL, crypto: webcrypto, TextEncoder,
        setTimeout: (callback) => { timers.set(++sequence, callback); return sequence; },
        clearTimeout: (id) => timers.delete(id),
    });
    vm.runInContext(source, context);
    return {
        target,
        calls,
        activate: (tabId = 7) => registered.activate({tabId, windowId: 1}),
        commit: (overrides) => registered.commit({tabId: 7, frameId: 0, url, ...overrides}),
        check: () => new Promise((resolve) => registered.message({type: "checkBridge"}, {}, resolve)),
        freeze: (id) => new Promise((resolve) => registered.message({type: "freezeLargest", id}, {}, resolve)),
        freezeTab: (id, pid, url) => new Promise((resolve) => registered.message({type: "freezeTab", id, pid, url}, {}, resolve)),
        dashboard: () => new Promise((resolve) => registered.message({type: "dashboard"}, {}, resolve)),
        alarm: () => registered.alarm({name: "suspend-inactive-tabs"}),
        tick: async () => {
            const [id, callback] = timers.entries().next().value;
            timers.delete(id);
            callback();
            await new Promise(setImmediate);
        },
        saved: () => saved,
    };
}

test("o popup consulta o app por Native Messaging", async () => {
    const app = safari({sendNativeMessage: async (id, message) => {
        assert.equal(id, "com.irinery.StopEatMyMemory");
        assert.equal(JSON.stringify(message), '{"action":"check"}');
        return {ok: true, pidCount: 2};
    }});
    assert.deepEqual(await app.check(), {ok: true, pidCount: 2});
});

const keyFor = (tab) => createHash("sha256").update(tab.url + "\n" + tab.title).digest("hex");
const backgroundTab = (id, domain, overrides = {}) => ({
    id, windowId: 1, active: false, status: "complete", url: `https://${domain}/`, title: domain, ...overrides,
});

test("suspende pelo ID entre duas abas com a mesma URL e restaura após reiniciar a extensão", async () => {
    const chosen = backgroundTab(1, "same.test");
    const peer = backgroundTab(2, "same.test", {active: true});
    const originalURL = chosen.url;
    const localState = {};
    const messages = [];
    const sendNativeMessage = async (_, request) => {
        messages.push(request.action);
        if (request.action === "parking") return {port: 39432};
        if (request.action === "inventory") return {ok: false, error: "Sem acesso aos PIDs."};
        assert.fail("A suspensão pelo ID dispensa o sinal nativo.");
    };
    const app = safari({tabList: [chosen, peer], initialStates: {}, localState, sendNativeMessage,
        executeScript: async ({target, args, func}) => {
            assert.equal(target.tabId, chosen.id);
            assert.equal(args[0], originalURL);
            assert.equal(args[2], true);
            const context = {
                document: {visibilityState: "hidden"},
                location: {href: chosen.url, replace: (destination) => { chosen.url = destination; }},
            };
            const result = vm.runInNewContext(`(${func})(...${JSON.stringify(args)})`, context);
            return [{result}];
        }});
    assert.equal((await app.dashboard()).tabs[0].freezeURL, originalURL);
    assert.equal((await app.freezeTab(chosen.id, undefined, originalURL)).ok, true);
    assert.equal(peer.url, originalURL);
    assert.match(chosen.url, /^http:\/\/127\.0\.0\.1:39432\/suspended#/);
    assert.equal(app.saved()[chosen.id].suspension.phase, "suspended");
    assert.deepEqual(messages, ["parking", "inventory", "parking", "inventory"]);

    const restored = {...chosen, id: 20, active: true};
    const afterRestart = safari({tabList: [restored], initialStates: {}, localState});
    await afterRestart.activate(restored.id);
    await afterRestart.tick();
    assert.deepEqual(afterRestart.calls, [["update", restored.id, originalURL]]);
    assert.equal(Object.keys(localState).length, 1);
    await afterRestart.commit({tabId: restored.id, url: originalURL});
    assert.deepEqual(localState, {});
});

test("respeita prazo, exclusão de domínio, áudio e seleção ao suspender sem PID", async () => {
    const chosen = backgroundTab(1, "ready.test");
    const recent = backgroundTab(2, "recent.test");
    const focused = backgroundTab(3, "active.test", {active: true});
    const audible = backgroundTab(4, "audio.test", {audible: true});
    const excluded = backgroundTab(5, "exclude.test");
    const shared = backgroundTab(6, "shared.test");
    const pending = [chosen, recent, focused, audible, excluded, shared];
    const attempts = [];
    const app = safari({tabList: pending, initialStates: Object.fromEntries(pending.map(({id}) => [id, {
        backgroundSince: Date.now() - (id === recent.id ? 2 : 16) * 60000,
    }])), preferences: {enabled: true, domains: {"exclude.test": {protected: true}}},
        sendNativeMessage: async (_, {action}) => action === "parking" ? {port: 39432} : {
            totalKiB: 1500000, matches: {[keyFor(shared)]: {canSuspend: false, manualEligible: false}},
        }, executeScript: async ({target, args}) => {
            attempts.push(target.tabId);
            chosen.url = args[1];
            return [{result: true}];
        }});
    await app.alarm();
    assert.deepEqual(attempts, [chosen.id]);
    assert.equal(app.saved()[chosen.id].suspension.phase, "suspended");
});

test("preserva a aba se o Safari recusar salvar a URL de recuperação", async () => {
    const chosen = backgroundTab(1, "no-space.test");
    const app = safari({tabList: [chosen], initialStates: {},
        sendNativeMessage: async (_, {action}) => action === "parking" ? {port: 39432} : {matches: {}},
        executeScript: async () => assert.fail("Não deve navegar antes de salvar a URL de recuperação."),
        beforeLocalSave: () => { throw new Error("Limite de armazenamento."); },
    });
    const result = await app.freezeTab(chosen.id, undefined, chosen.url);
    assert.match(result.error, /Limite de armazenamento/);
    assert.equal(app.saved()[chosen.id].suspension, undefined);
    assert.deepEqual(app.calls, []);
});

test("mantém a página original quando a extensão não pode acessar o endereço local", async () => {
    const chosen = backgroundTab(1, "source-only.test");
    const localState = {};
    const app = safari({tabList: [chosen], initialStates: {}, localState, loopbackPermission: false,
        sendNativeMessage: async (_, {action}) => action === "parking" ? {port: 39432} : {matches: {}},
        executeScript: async () => assert.fail("Sem acesso à página local, a aba não deve navegar."),
    });
    const result = await app.freezeTab(chosen.id, undefined, chosen.url);
    assert.match(result.error, /acesso da extensão a 127\.0\.0\.1/);
    assert.deepEqual(localState, {});
    assert.deepEqual(app.calls, []);
});

test("reativa substituindo a página local na mesma entrada do histórico", async () => {
    const parkedURL = "http://127.0.0.1:39432/suspended#0a4b6f96-5c54-46a7-88a4-e899f9f5d7d1";
    const key = "suspension:0a4b6f96-5c54-46a7-88a4-e899f9f5d7d1";
    const localState = {[key]: {parkedURL, url}};
    const replaced = [];
    const app = safari({tab: {url: parkedURL}, initialStates: {}, localState,
        executeScript: async ({target, args, func}) => {
            assert.equal(target.tabId, 7);
            const scope = {location: {href: parkedURL, replace: (address) => replaced.push(address)}};
            const result = vm.runInNewContext(`(${func})(...${JSON.stringify(args)})`, scope);
            return [{result}];
        }});
    await app.activate();
    await app.tick();
    assert.deepEqual(replaced, [url]);
    assert.deepEqual(app.calls, []);
    assert.ok(localState[key]);
    await app.commit();
    assert.deepEqual(localState, {});
});

test("move a aba selecionada com maior uso pro fundo antes do sinal", async () => {
    const biggest = backgroundTab(1, "big.test", {active: true});
    const other = backgroundTab(2, "other.test");
    const app = safari({tabList: [biggest, other], initialStates: {}, sendNativeMessage: async (_, request) => {
        if (request.action === "inventory") return {totalKiB: 2400000, largestKiB: 1700000,
            matches: {[keyFor(biggest)]: {rssKiB: 1700000, manualEligible: true, pid: 123}}};
        assert.equal(request.url, biggest.url);
        assert.equal(request.expectedPID, 123);
        assert.equal(biggest.active, false);
        return {suspended: true};
    }});
    assert.equal((await app.freeze(biggest.id)).ok, true);
    assert.deepEqual(app.calls, [["select", other.id]]);
    assert.equal(app.saved()[biggest.id].suspension.phase, "suspended");
});

test("o congelamento manual recusa se o maior uso mudou", async () => {
    const biggest = backgroundTab(1, "big.test", {active: true});
    const other = backgroundTab(2, "other.test");
    const app = safari({tabList: [biggest, other], initialStates: {}, sendNativeMessage: async (_, request) => {
        assert.equal(request.action, "inventory");
        return {totalKiB: 2400000, largestKiB: 1700000,
            matches: {[keyFor(biggest)]: {rssKiB: 1700000, manualEligible: true, pid: 123}}};
    }});
    assert.equal((await app.freeze(other.id)).ok, false);
    assert.deepEqual(app.calls, []);
});

test("congela só a aba escolhida na lista abaixo de 2 GB", async () => {
    const biggest = backgroundTab(1, "big.test", {active: true});
    const chosen = backgroundTab(2, "chosen.test");
    const calls = [];
    const app = safari({tabList: [biggest, chosen], initialStates: {}, preferences: {enabled: false},
        sendNativeMessage: async (_, request) => {
            if (request.action === "inventory") return {totalKiB: 610 * 1024, largestKiB: 500 * 1024, matches: {
                [keyFor(biggest)]: {rssKiB: 500 * 1024, manualEligible: true, pid: 123},
                [keyFor(chosen)]: {rssKiB: 110 * 1024, manualEligible: true, canSuspend: true, pid: 124},
            }};
            calls.push(request);
            return {suspended: true};
        }});
    const dashboard = await app.dashboard();
    assert.equal(dashboard.largest, null);
    assert.equal(dashboard.tabs[1].freezePID, 124);
    assert.equal((await app.freezeTab(chosen.id, 123)).ok, false);
    assert.equal((await app.freezeTab(chosen.id, 124)).ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, chosen.url);
    assert.equal(calls[0].expectedPID, 124);
    assert.equal(app.saved()[chosen.id].suspension.phase, "suspended");
});

test("suspende por tempo mesmo abaixo de 2 GB e mostra a recusa do auxiliar", async () => {
    const old = backgroundTab(1, "old.test");
    const recent = backgroundTab(2, "recent.test");
    const calls = [];
    const app = safari({tabList: [old, recent], initialStates: {
        1: {backgroundSince: Date.now() - 16 * 60000},
        2: {backgroundSince: Date.now() - 2 * 60000},
    }, preferences: {enabled: true}, sendNativeMessage: async (_, request) => {
        if (request.action === "inventory") return {totalKiB: 610 * 1024, matches: {
            [keyFor(old)]: {rssKiB: 200 * 1024, pid: 123, canSuspend: true, manualEligible: true},
            [keyFor(recent)]: {rssKiB: 410 * 1024, pid: 124, canSuspend: true, manualEligible: true},
        }};
        calls.push(request);
        return {suspended: false, reason: "page-not-exclusive"};
    }});
    await app.alarm();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, old.url);
    assert.equal(calls[0].expectedPID, 123);
    assert.equal(calls[0].pressure, false);
    assert.match((await app.dashboard()).tabs[0].automaticReason, /exclusiva/);
});

test("acima de 2 GB suspende só o necessário, pela aba elegível mais antiga", async () => {
    const old = backgroundTab(1, "old.test");
    const recent = backgroundTab(2, "recent.test");
    const protectedTab = backgroundTab(3, "protected.test");
    const focused = backgroundTab(4, "active.test", {active: true});
    const tabs = [recent, protectedTab, old, focused];
    const calls = [];
    const app = safari({tabList: tabs, initialStates: {
        1: {backgroundSince: Date.now() - 5 * 60000},
        2: {backgroundSince: Date.now() - 2 * 60000},
        3: {backgroundSince: Date.now() - 20 * 60000},
    }, preferences: {enabled: true, domains: {"protected.test": {protected: true}}},
    sendNativeMessage: async (_, request) => {
        if (request.action === "inventory") return {totalKiB: 2300 * 1024, matches: Object.fromEntries(
            tabs.map((tab) => [keyFor(tab), {rssKiB: 600 * 1024, canSuspend: !tab.active}]),
        )};
        calls.push(request);
        return {suspended: true, releasedKiB: 600 * 1024};
    }});
    await app.alarm();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, old.url);
    assert.equal(calls[0].pressure, true);
});

test("usa 15 minutos por padrão e respeita o tempo salvo no domínio", async () => {
    const defaultTab = backgroundTab(1, "default.test");
    const custom = backgroundTab(2, "custom.test");
    const audio = backgroundTab(3, "sound.test", {audible: true});
    const calls = [];
    const app = safari({tabList: [defaultTab, custom, audio], initialStates: {
        1: {backgroundSince: Date.now() - 14 * 60000},
        2: {backgroundSince: Date.now() - 6 * 60000},
        3: {backgroundSince: Date.now() - 20 * 60000},
    }, preferences: {enabled: true, domains: {"custom.test": {minutes: 5}}},
    sendNativeMessage: async (_, request) => {
        if (request.action === "inventory") return {totalKiB: 0, matches: {}};
        calls.push(request);
        return {suspended: true};
    }});
    await app.alarm();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, custom.url);
    assert.equal(calls[0].pressure, false);
});

test("a varredura migra o estado anterior quando o Safari rejeita sobrescrever a chave antiga", async () => {
    const old = backgroundTab(1, "old.test", {url: "https://old.test/🔒"});
    const calls = [];
    const app = safari({tabList: [old], initialStates: {
        1: {backgroundSince: Date.now() - 16 * 60000},
        2: {suspension: {url: "https://closed.test/🔒", phase: "suspended"}},
    }, preferences: {enabled: true}, beforeSave: (data) => {
        if (Object.hasOwn(data, "tabs")) throw new Error("Exceeded storage quota.");
        assert.match(data.tabState, /^[\x20-\x7e]+$/);
    }, sendNativeMessage: async (_, request) => {
        if (request.action === "inventory") return {totalKiB: 200 * 1024, matches: {}};
        calls.push(request);
        return {suspended: true};
    }});
    await app.alarm();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, old.url);
    assert.equal(app.saved()[old.id].suspension.phase, "suspended");
    assert.equal(app.saved()[old.id].suspension.url, old.url);
});

test("uma recusa ao salvar a reativação evita o sinal e permite tentar no próximo alarme", async () => {
    const old = backgroundTab(1, "old.test");
    const calls = [];
    let reject = true;
    const app = safari({tabList: [old], initialStates: {
        1: {backgroundSince: Date.now() - 16 * 60000},
    }, preferences: {enabled: true}, beforeSave: ({tabState}) => {
        if (reject && JSON.parse(tabState)[old.id]?.suspension?.phase === "requesting") {
            throw new Error("Exceeded storage quota.");
        }
    }, sendNativeMessage: async (_, request) => {
        if (request.action === "inventory") return {totalKiB: 200 * 1024, matches: {}};
        calls.push(request);
        return {suspended: true};
    }});
    await app.alarm();
    assert.deepEqual(calls, []);
    assert.equal(app.saved()[old.id].suspension, undefined);
    reject = false;
    await app.alarm();
    assert.equal(calls.length, 1);
    assert.equal(app.saved()[old.id].suspension.phase, "suspended");
});

test("usa a recarga nativa e evita duplicar o carregamento", async () => {
    const app = safari();
    await app.activate();
    await app.commit();
    await app.tick();
    assert.deepEqual(app.calls, []);
    assert.equal(app.saved()[7].suspension, undefined);
});

test("recarrega a mesma aba se o Safari não iniciar a recarga", async () => {
    const app = safari();
    await app.activate();
    await app.tick();
    assert.deepEqual(app.calls, [["reload", 7]]);
    await app.commit();
    await app.tick();
    assert.deepEqual(app.calls, [["reload", 7]]);
});

test("restaura a URL original na mesma aba quando Safari deixa a URL vazia", async () => {
    const app = safari({tab: {url: undefined}});
    await app.activate();
    await app.tick();
    assert.deepEqual(app.calls, [["update", 7, url]]);
});

test("preserva a navegação iniciada pelo usuário", async () => {
    const app = safari({tab: {url: "https://example.org/"}});
    await app.activate();
    await app.tick();
    assert.deepEqual(app.calls, []);
    assert.equal(app.saved()[7].suspension, undefined);
});

test("não recarrega se o usuário já saiu da aba", async () => {
    const app = safari();
    await app.activate();
    app.target.active = false;
    await app.tick();
    assert.deepEqual(app.calls, []);
});

test("aguarda uma recarga nativa que já está em andamento", async () => {
    const app = safari({tab: {status: "loading"}});
    await app.activate();
    await app.tick();
    assert.deepEqual(app.calls, []);
    app.target.status = "complete";
    await app.commit();
    await app.tick();
    assert.deepEqual(app.calls, []);
});
