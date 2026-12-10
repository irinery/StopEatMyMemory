const field = (id) => document.getElementById(id);
const api = globalThis.browser;
const domainSelect = field("domain");
let settings = settingsPolicy.settingsFor();
let snapshot = {tabs: [], totalKiB: null};
let refreshing = false;
let freezing = null;
let writes = Promise.resolve();

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function formatMemory(kib) {
    if (!Number.isFinite(kib)) return "—";
    if (kib >= 1024 * 1024) return `${(kib / (1024 * 1024)).toLocaleString("pt-BR", {maximumFractionDigits: 2})} GB`;
    return `${Math.round(kib / 1024).toLocaleString("pt-BR")} MB`;
}

function report(id, message, error = false) {
    const output = field(id);
    output.textContent = message;
    output.dataset.error = String(error);
}

function domainRules() {
    const domain = domainSelect.value;
    const saved = Object.hasOwn(settings.domains, domain) ? settings.domains[domain] : {};
    field("domain-fields").disabled = !domain || !api;
    field("protected").checked = saved?.protected === true;
    field("domain-minutes").value = settingsPolicy.validMinutes(saved?.minutes) ? saved.minutes : "";
    field("domain-minutes").placeholder = settings.minutes ? `Padrão: ${settings.minutes} min` : "Padrão desativado";
    field("reset").disabled = !Object.hasOwn(settings.domains, domain);
    report("domain-status", "");
}

function renderDomains() {
    const selected = domainSelect.value;
    const domains = [...new Set([
        ...Object.keys(settings.domains),
        ...snapshot.tabs.map((tab) => tab.domain).filter(Boolean),
    ])].sort((a, b) => a.localeCompare(b, "pt-BR"));
    const placeholder = element("option", "Selecione um domínio");
    placeholder.value = "";
    const options = domains.map((domain) => {
        const option = element("option", domain);
        option.value = domain;
        return option;
    });
    domainSelect.replaceChildren(placeholder, ...options);
    domainSelect.value = domains.includes(selected) ? selected : "";
    if (domainSelect.value !== selected) domainRules();
}

function selectDomain(domain, event) {
    domainSelect.value = domain;
    domainRules();
    if (event.detail === 0) domainSelect.focus();
    else domainSelect.scrollIntoView({block: "nearest"});
}

function renderTabs() {
    const text = field("search").value.trim().toLocaleLowerCase("pt-BR");
    const tabs = snapshot.tabs.filter((tab) => `${tab.title ?? ""} ${tab.domain ?? ""}`.toLocaleLowerCase("pt-BR").includes(text));
    const rows = tabs.map((tab) => {
        const row = element("tr");
        const name = element("td");
        name.append(element("span", tab.title || "Aba sem título", "tab-name"),
            element("span", tab.domain || "Domínio indisponível", "tab-domain"));

        const state = element("td", tab.suspended ? "Suspensa" : tab.active ? "Selecionada" :
            tab.audible ? "Com áudio" : "Segundo plano", "tab-state");
        if (!tab.active && !tab.suspended && tab.backgroundSince) {
            const minutes = Math.max(0, Math.floor((Date.now() - tab.backgroundSince) / 60000));
            state.append(element("small", `${minutes} min`, "tab-time"));
            const rule = settingsPolicy.ruleFor(settings, tab.domain);
            if (settings.enabled && !rule.protected && rule.minutes > 0 && minutes >= rule.minutes) {
                const reason = tab.freezeReason ?? tab.automaticReason;
                if (reason) state.append(element("small", reason, "tab-reason"));
            }
        }
        const rss = element("td", formatMemory(tab.rssKiB), "rss");
        const action = element("td");
        if (tab.domain) {
            const rule = settingsPolicy.ruleFor(settings, tab.domain);
            const label = rule.protected ? "Protegido" : Object.hasOwn(settings.domains, tab.domain) ? "Personalizada" : "Padrão";
            const button = element("button", label, "rule");
            button.type = "button";
            button.setAttribute("aria-label", `Editar regra de ${tab.domain}`);
            button.addEventListener("click", (event) => selectDomain(tab.domain, event));
            action.append(button);
        } else {
            action.textContent = "—";
        }
        const freezeCell = element("td");
        if (tab.domain && !tab.suspended) {
            const freeze = element("button", freezing === tab.id ? "Congelando…" : "Congelar aba", "freeze-tab");
            freeze.type = "button";
            freeze.disabled = freezing !== null || !tab.freezeURL;
            freeze.title = tab.freezeReason ?? "";
            freeze.setAttribute("aria-label", `Congelar aba ${tab.title || tab.domain}`);
            freeze.addEventListener("click", () => freezeTab(tab));
            freezeCell.append(freeze);
        }
        row.append(name, state, rss, action, freezeCell);
        return row;
    });
    field("tab-list").replaceChildren(...rows);
    field("empty").hidden = rows.length > 0;
    field("empty").textContent = !api ? "Abra esta página pelo botão da extensão no Safari." :
        text ? "Nenhuma aba corresponde à busca." : "Nenhuma aba disponível.";
}

async function freezeTab(tab) {
    if (freezing !== null) return;
    freezing = tab.id;
    report("tab-action-status", "");
    renderTabs();
    try {
        const result = await api.runtime.sendMessage({type: "freezeTab", id: tab.id, pid: tab.freezePID, url: tab.freezeURL});
        if (!result?.ok) throw new Error(result?.error ?? "O Safari não respondeu.");
        snapshot = {...snapshot, tabs: snapshot.tabs.map((item) => item.id === tab.id
            ? {...item, suspended: true, rssKiB: undefined} : item)};
        report("tab-action-status", "Aba congelada.");
    } catch (error) {
        report("tab-action-status", error.message, true);
    } finally {
        freezing = null;
        renderTabs();
        await refresh();
    }
}

function renderSummary() {
    const measured = snapshot.totalKiB != null && (snapshot.measuredTabs > 0 || snapshot.webTabs === 0);
    const pressure = measured && snapshot.totalKiB > settingsPolicy.limitKiB;
    field("used").textContent = measured ? formatMemory(snapshot.totalKiB) : "—";
    field("tab-count").textContent = api ? snapshot.tabs.length : "—";
    field("suspended-count").textContent = api ? snapshot.tabs.filter((tab) => tab.suspended).length : "—";
    field("meter").value = snapshot.totalKiB ?? 0;
    field("meter").closest(".usage").dataset.pressure = String(pressure);
    const connection = field("connection");
    connection.textContent = !api ? "Prévia" : snapshot.error ? "Medição indisponível" :
        snapshot.totalKiB != null ? "App conectado" : "Verificando conexão";
    connection.title = snapshot.error ?? "";
    connection.dataset.state = !snapshot.error && snapshot.totalKiB != null ? "online" : "";
    const coverage = snapshot.error ?? (!api ? "A medição fica disponível no Safari." :
        snapshot.totalKiB == null ? "Aguardando leitura do app." :
        `${snapshot.measuredTabs} de ${snapshot.webTabs} abas web medidas${pressure ? ". Acima do limite." : "."}`);
    field("coverage").textContent = [coverage, snapshot.trackingError].filter(Boolean).join(" ");
}

function applyDefaults() {
    field("enabled").checked = settings.enabled;
    field("minutes").value = settings.minutes;
}

async function refresh() {
    if (refreshing || !api) return;
    refreshing = true;
    const button = field("refresh");
    button.disabled = true;
    try {
        const result = await api.runtime.sendMessage({type: "dashboard"});
        if (!result || result.ok === false) throw new Error(result?.error ?? "O Safari não respondeu.");
        snapshot = result;
    } catch (error) {
        snapshot = {...snapshot, totalKiB: null, error: error.message};
    } finally {
        renderDomains();
        renderTabs();
        renderSummary();
        button.disabled = false;
        refreshing = false;
    }
}

function store(change, status, message) {
    const apply = async () => {
        const {settings: old} = await api.storage.local.get("settings");
        settings = change(settingsPolicy.settingsFor(old));
        await api.storage.local.set({settings});
        applyDefaults();
        renderDomains();
        renderTabs();
        domainRules();
        report(status, message);
    };
    writes = writes.catch(() => {}).then(apply);
    writes.catch((error) => report(status, error.message, true));
}

field("defaults").addEventListener("submit", (event) => {
    event.preventDefault();
    const enabled = field("enabled").checked;
    const minutes = field("minutes").valueAsNumber;
    if (!settingsPolicy.validMinutes(minutes)) return;
    store((previous) => ({...previous, enabled, minutes}), "defaults-status", "Regra padrão salva.");
});

field("domain-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const domain = domainSelect.value;
    const keep = field("protected").checked;
    const minutes = field("domain-minutes").valueAsNumber;
    if (!domain || (!Number.isNaN(minutes) && !settingsPolicy.validMinutes(minutes))) return;
    const rule = {protected: keep, ...(Number.isNaN(minutes) ? {} : {minutes})};
    store((previous) => ({...previous, domains: {...previous.domains, [domain]: rule}}),
        "domain-status", `Regra salva para ${domain}.`);
});

field("reset").addEventListener("click", () => {
    const domain = domainSelect.value;
    if (!domain) return;
    store((previous) => {
        const domains = {...previous.domains};
        delete domains[domain];
        return {...previous, domains};
    }, "domain-status", "Regra padrão restaurada.");
});

domainSelect.addEventListener("change", domainRules);
field("search").addEventListener("input", renderTabs);
field("refresh").addEventListener("click", refresh);
field("open-setup").addEventListener("click", async () => {
    try {
        const result = await api.runtime.sendMessage({type: "openSetup"});
        if (!result?.ok) throw new Error(result?.error ?? "O auxiliar não respondeu.");
    } catch (error) {
        report("tab-action-status", error.message, true);
    }
});

async function start() {
    if (api) {
        const {settings: saved} = await api.storage.local.get("settings");
        settings = settingsPolicy.settingsFor(saved);
    }
    applyDefaults();
    domainRules();
    renderSummary();
    renderTabs();
    if (api) {
        await refresh();
        setInterval(() => { if (!document.hidden) refresh(); }, 30000);
    } else {
        for (const control of document.querySelectorAll("button, select, #defaults input")) control.disabled = true;
    }
}

start().catch((error) => report("defaults-status", error.message, true));
