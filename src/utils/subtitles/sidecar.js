const displayNames = new Intl.DisplayNames(["vi"], { type: "language" });

export function normalizeLanguage(code) {
    if (!/^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?$/i.test(code))
        return null;
    try {
        const normalized = Intl.getCanonicalLocales(code)[0];
        const base = normalized.split("-")[0];
        if (base === "und" || displayNames.of(base) === base) return null;
        return normalized;
    } catch {
        return null;
    }
}

export function languageName(code) {
    const normalized =
        typeof code === "string" ? normalizeLanguage(code) : null;
    return normalized ? displayNames.of(normalized) : "Không rõ";
}

export function findSidecars(video, folderRecords) {
    const matched = [];
    const others = [];
    const base = video.name
        .replace(/\.[^.]+$/, "")
        .normalize("NFC")
        .toLowerCase();
    const wholeBase = base.replace(/\.part\d+$/i, "");
    for (const record of folderRecords) {
        if (
            record.type !== "file" ||
            record.trashedAt ||
            record.file_id == null ||
            !/\.(srt|vtt|ass|ssa)$/i.test(record.name)
        )
            continue;
        const name = record.name
            .replace(/\.[^.]+$/, "")
            .normalize("NFC")
            .toLowerCase();
        let suffix;
        let whole = false;
        if (
            name === base ||
            name.startsWith(`${base}.`) ||
            name.startsWith(`${base}_`)
        ) {
            suffix = name.slice(base.length);
        } else if (
            wholeBase !== base &&
            (name === wholeBase ||
                name.startsWith(`${wholeBase}.`) ||
                name.startsWith(`${wholeBase}_`))
        ) {
            suffix = name.slice(wholeBase.length);
            whole = true;
        } else {
            others.push({ record, lang: null, forced: false });
            continue;
        }
        if (/^[._]part\d{2,4}(?:[._]|$)/.test(suffix)) {
            others.push({ record, lang: null, forced: false });
            continue;
        }
        const parts = suffix ? suffix.slice(1).split(/[._]/) : [];
        const forced = parts.some((part) => part === "forced");
        const languageParts = parts.filter((part) => part !== "forced");
        const lang =
            languageParts.length === 1
                ? normalizeLanguage(languageParts[0])
                : null;
        matched.push(
            whole
                ? { record, lang, forced, whole: true }
                : { record, lang, forced },
        );
    }
    return { matched, others };
}
