import { languageName } from "./sidecar.js";

export function subtitleLabels(matched) {
    const labels = matched.map((item) => {
        const title =
            item.embedded &&
            item.name &&
            !/^(subtitlehandler|track \d+)$/i.test(item.name) &&
            item.name.toLowerCase() !== (item.lang ?? "").toLowerCase()
                ? ` · ${item.name}`
                : "";
        return `${languageName(item.lang)} · ${
            item.embedded ? "trong file" : "file kèm"
        }${title}${item.forced ? " (bắt buộc)" : ""}${
            item.supported === false ? " (chưa hỗ trợ)" : ""
        }`;
    });
    return labels.map((label, i) => {
        if (
            matched[i].embedded &&
            labels.indexOf(label) !== labels.lastIndexOf(label)
        )
            return `${label} ${
                labels.slice(0, i + 1).filter((x) => x === label).length
            }`;
        return !matched[i].embedded &&
            (!matched[i].lang ||
                labels.indexOf(label) !== labels.lastIndexOf(label))
            ? `${label} · ${matched[i].record.name}`
            : label;
    });
}

export function autoSubtitle(matched, language) {
    if (!language || language === "off") return null;
    const lang = language === "und" ? null : language;
    const eligible = matched.filter(
        (item) => item.lang === lang && item.supported !== false,
    );
    return (
        eligible.find(
            (item) => !item.embedded && !item.whole && !item.forced,
        ) ??
        eligible.find((item) => !item.embedded && !item.whole) ??
        eligible.find((item) => !item.embedded && !item.forced) ??
        eligible.find((item) => !item.embedded) ??
        eligible.find((item) => !item.forced) ??
        eligible[0] ??
        null
    );
}

export function selectSubtitle(
    choice,
    visit,
    group,
    recordId,
    matched,
    others,
    preference,
) {
    if (choice?.visit === visit && choice.group === group) {
        return (
            [...matched, ...others].find((item) =>
                item.embedded
                    ? choice.key === `embedded:${recordId}:${item.id}`
                    : choice.key === `sidecar:${item.record.id}`,
            ) ?? null
        );
    }
    if (choice?.group === group && choice.whole) {
        const same = matched.find(
            (item) => item.whole && choice.key === `sidecar:${item.record.id}`,
        );
        if (same) return same;
    }
    return autoSubtitle(matched, preference);
}

export function subtitlePreference(item, matched, previous) {
    if (!item) return "off";
    if (!matched.includes(item)) return previous;
    return item.lang ?? "und";
}
