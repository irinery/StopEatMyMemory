const form = document.querySelector("form");
const status = document.querySelector("output");
const field = (id) => document.getElementById(id);
const fields = ["enabled", "minutes", "memoryMiB"];

async function load() {
    const {settings = {enabled: false, minutes: 15, memoryMiB: 0}} =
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
    };
    if (settings.enabled && !settings.minutes && !settings.memoryMiB) {
        status.textContent = "Ative pelo menos um critério.";
        return;
    }

    await browser.storage.local.set({settings});
    try {
        const result = await browser.runtime.sendMessage({type: "checkBridge"});
        status.textContent = result?.ok ? "Configuração salva. App conectado." :
            (result?.error ?? "O app não respondeu.");
    } catch {
        status.textContent = "Configuração salva. Abra o StopEatMyMemory no Mac.";
    }
});

load().catch((error) => { status.textContent = error.message; });
