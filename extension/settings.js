const form = document.querySelector("form");
const status = document.querySelector("output");
const field = (id) => document.getElementById(id);
const fields = ["enabled", "minutes", "memoryMiB", "token"];

async function load() {
    const {settings = {enabled: false, minutes: 15, memoryMiB: 0, token: ""}} =
        await browser.storage.local.get("settings");
    for (const id of fields) {
        if (id === "enabled") field(id).checked = settings[id];
        else field(id).value = settings[id];
    }
}

form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const settings = {
        enabled: field("enabled").checked,
        minutes: field("minutes").valueAsNumber,
        memoryMiB: field("memoryMiB").valueAsNumber,
        token: field("token").value.trim(),
    };
    if (settings.enabled && (!settings.token || (!settings.minutes && !settings.memoryMiB))) {
        status.textContent = "Informe o token e ative pelo menos um critério.";
        return;
    }

    await browser.storage.local.set({settings});
    if (!settings.token) {
        status.textContent = "Configuração salva.";
        return;
    }

    try {
        const result = await browser.runtime.sendMessage({type: "checkBridge"});
        status.textContent = result?.ok ? "Configuração salva. Auxiliar pronto." :
            (result?.error ?? "O auxiliar não respondeu.");
    } catch {
        status.textContent = "Configuração salva. O auxiliar não respondeu.";
    }
});

load().catch((error) => { status.textContent = error.message; });
