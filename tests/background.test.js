const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync("extension/background.js", "utf8");
const url = "https://www.youtube.com/watch?v=example&t=30";

function safari({phase = "suspended", tab = {}, fetch} = {}) {
    const registered = {};
    const on = (event) => ({addListener: (listener) => { registered[event] = listener; }});
    const state = {suspension: {url, phase, requestedAt: Date.now()}};
    const calls = [];
    const timers = new Map();
    let sequence = 0;
    let saved;
    const target = {id: 7, windowId: 1, active: true, status: "complete", url, ...tab};
    const browser = {
        storage: {
            session: {
                get: async () => ({tabs: {7: state}}),
                set: async ({tabs}) => { saved = structuredClone(tabs); },
            },
            local: {get: async () => ({settings: {enabled: true, minutes: 1, memoryMiB: 0, token: "test"}})},
        },
        tabs: {
            onActivated: on("activate"),
            onRemoved: on("remove"),
            get: async () => ({...target}),
            query: async () => [{...target}],
            reload: async (id) => calls.push(["reload", id]),
            update: async (id, options) => calls.push(["update", id, options.url]),
        },
        webNavigation: {onCommitted: on("commit")},
        runtime: {onMessage: on("message")},
        alarms: {onAlarm: on("alarm"), get: async () => ({})},
    };
    const context = vm.createContext({
        browser, fetch, console, URL, AbortSignal,
        setTimeout: (callback) => { timers.set(++sequence, callback); return sequence; },
        clearTimeout: (id) => timers.delete(id),
    });
    vm.runInContext(source, context);
    return {
        target,
        calls,
        activate: () => registered.activate({tabId: 7, windowId: 1}),
        commit: (overrides) => registered.commit({tabId: 7, frameId: 0, url, ...overrides}),
        tick: async () => {
            const [id, callback] = timers.entries().next().value;
            timers.delete(id);
            callback();
            await new Promise(setImmediate);
        },
        saved: () => saved,
    };
}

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
