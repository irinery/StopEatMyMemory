const field = (id) => document.getElementById(id);
let snapshot;
let busy = false;

function memory(kib) {
    const gb = kib >= 1024 * 1024;
    return `${(kib / (gb ? 1024 * 1024 : 1024)).toLocaleString("pt-BR", {maximumFractionDigits: gb ? 2 : 0})} ${gb ? "GB" : "MB"}`;
}

function status(text, error = false) {
    field("status").textContent = text;
    field("status").dataset.error = String(error);
}

async function refresh() {
    try {
        const result = await browser.runtime.sendMessage({type: "dashboard"});
        if (!result || result.ok === false) throw new Error(result?.error ?? "Sem resposta do Safari.");
        snapshot = result;
        const available = result.totalKiB != null && (result.measuredTabs > 0 || result.webTabs === 0);
        field("memory").textContent = available ? memory(result.totalKiB) : "—";
        field("meter").value = result.totalKiB ?? 0;
        field("coverage").textContent = available
            ? `${result.measuredTabs}/${result.webTabs} abas medidas · ${result.tabs.filter((tab) => tab.suspended).length} suspensas`
            : "Medição indisponível";
        const over = available && result.totalKiB > settingsPolicy.limitKiB;
        field("pressure").hidden = !over;
        field("target").textContent = result.largest
            ? `${result.largest.title || "Aba sem título"} · ${memory(result.largest.rssKiB)}`
            : "Maior aba indisponível neste perfil.";
        field("freeze").disabled = busy || !result.largest;
        if (!available && result.error) status(result.error, true);
        else if (!available) status("Confira os PIDs no app.", true);
    } catch (error) {
        snapshot = null;
        field("memory").textContent = "—";
        field("meter").value = 0;
        field("coverage").textContent = "Medição indisponível";
        field("pressure").hidden = true;
        status(error.message, true);
    }
}

field("refresh").addEventListener("click", async () => {
    status("");
    await refresh();
});

field("settings").addEventListener("click", () => {
    browser.runtime.openOptionsPage().catch((error) => status(error.message, true));
});

field("freeze").addEventListener("click", async () => {
    if (busy || !snapshot?.largest) return;
    busy = true;
    field("freeze").disabled = true;
    status("Congelando…");
    try {
        const result = await browser.runtime.sendMessage({type: "freezeLargest", id: snapshot.largest.id});
        if (!result?.ok) throw new Error(result?.error ?? "Não foi possível congelar a aba.");
        status("Aba congelada.");
    } catch (error) {
        status(error.message, true);
    } finally {
        busy = false;
        await refresh();
    }
});

if (globalThis.browser) refresh();
else {
    field("coverage").textContent = "Prévia";
    field("refresh").disabled = true;
    field("settings").disabled = true;
}
