const settingsPolicy = (() => {
    const limitKiB = 2 * 1024 * 1024;
    const defaultMinutes = 15;

    function validMinutes(value) {
        return Number.isInteger(value) && value >= 0 && value <= 10080;
    }

    function settingsFor(saved = {}) {
        return {
            enabled: saved.enabled === true,
            minutes: validMinutes(saved.minutes) ? saved.minutes : defaultMinutes,
            memoryMiB: Number.isInteger(saved.memoryMiB) && saved.memoryMiB > 0 && saved.memoryMiB <= 1048576 ? saved.memoryMiB : 0,
            domains: saved.domains && typeof saved.domains === "object" ? saved.domains : {},
        };
    }

    function domainFor(url) {
        try {
            const page = new URL(url);
            if (page.protocol === "http:" || page.protocol === "https:") return page.hostname.toLowerCase();
        } catch {
            // Safari can hide the URL when site access is unavailable.
        }
        return null;
    }

    function ruleFor(settings, domain) {
        const local = Object.hasOwn(settings.domains, domain) ? settings.domains[domain] : {};
        return {
            protected: local?.protected === true,
            minutes: validMinutes(local?.minutes) ? local.minutes : settings.minutes,
        };
    }

    function candidates(tabs, states, settings, measured, now) {
        return tabs.flatMap((tab) => {
            const domain = domainFor(tab.url);
            const state = states.get(tab.id);
            if (!domain || tab.active || tab.audible || tab.status !== "complete" || state?.suspension) return [];
            const rule = ruleFor(settings, domain);
            if (rule.protected) return [];

            const since = state?.backgroundSince ?? now;
            const rss = measured.get(tab.id);
            if (rss?.canSuspend === false) return [];
            const elapsed = rule.minutes > 0 && now - since >= rule.minutes * 60000;
            const legacyLimit = settings.memoryMiB > 0 && (!rss || rss.rssKiB >= settings.memoryMiB * 1024);
            if (!elapsed && !legacyLimit && !rss?.canSuspend) return [];
            return [{
                id: tab.id, url: tab.url, title: tab.title ?? "", since,
                rssKiB: rss?.rssKiB ?? 0, canSuspend: rss?.canSuspend === true,
                elapsed, legacyLimit,
            }];
        }).sort((a, b) => Number(b.elapsed || b.legacyLimit) - Number(a.elapsed || a.legacyLimit)
            || Number(b.canSuspend) - Number(a.canSuspend)
            || a.since - b.since || b.rssKiB - a.rssKiB);
    }

    return {limitKiB, defaultMinutes, validMinutes, settingsFor, domainFor, ruleFor, candidates};
})();
