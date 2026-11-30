function run() {
    const safari = Application("com.apple.Safari");
    if (!safari.running()) return "[]";

    const result = [];
    for (const window of safari.windows()) {
        const selected = window.currentTab().index();
        for (const tab of window.tabs()) {
            result.push({
                selected: tab.index() === selected,
                url: tab.url() ?? "",
                title: tab.name() ?? "",
            });
        }
    }
    return JSON.stringify(result);
}
