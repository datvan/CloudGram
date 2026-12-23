export function shiftCues(cues, selection, offset) {
    const shift = selection.whole && !selection.embedded ? offset : 0;
    return cues.flatMap((cue) => {
        const start = Math.max(0, cue.start - shift);
        const end = cue.end - shift;
        return end > start ? [{ ...cue, start, end }] : [];
    });
}

export function decodeSubtitle(bytes) {
    let text;
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        text = new TextDecoder("utf-8").decode(bytes.subarray(3));
    } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        text = new TextDecoder("utf-16le").decode(bytes.subarray(2));
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        text = new TextDecoder("utf-16be").decode(bytes.subarray(2));
    } else {
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
            text = new TextDecoder("windows-1258").decode(bytes);
        }
    }
    return text
        .replace(/^\ufeff/, "")
        .replace(/\r\n?/g, "\n")
        .normalize("NFC");
}

function timestamp(value, ass = false) {
    const match = value
        .trim()
        .match(
            ass
                ? /^(\d+):([0-5]\d):([0-5]\d)\.(\d{1,2})$/
                : /^(?:(\d+):)?([0-5]\d):([0-5]\d)[.,](\d{3})$/,
        );
    if (!match) return NaN;
    return (
        Number(match[1] || 0) * 3600 +
        Number(match[2]) * 60 +
        Number(match[3]) +
        Number(`0.${match[4]}`)
    );
}

function plainText(text) {
    return text
        .replace(/<[^>]*>/g, "")
        .replace(/&(?!(?:amp|lt|gt|nbsp|lrm|rlm);)/g, "&amp;")
        .replace(/</g, "&lt;");
}

export function cueText(raw, format) {
    let content = raw;
    if (format === "ass") {
        const fields = raw.split(",");
        if (fields.length < 9) return "";
        content = fields.slice(8).join(",");
        if (/\{[^}]*\\p[1-9]\d*\b[^}]*\}/i.test(content)) return "";
        content = content
            .replace(/\{[^}]*\}/g, "")
            .replace(/\\[Nn]/g, "\n")
            .replace(/\\h/g, " ");
    }
    return plainText(content.replace(/\r\n?/g, "\n"));
}

function addCue(cues, start, end, text) {
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        cues.push({
            start,
            end,
            text: plainText(text.replace(/\n[\s\n]*$/, "")),
        });
    }
}

function parseTimedBlocks(text, vtt) {
    const cues = [];
    for (const block of text.split(/\n[\t ]*\n/)) {
        const lines = block.split("\n");
        if (
            vtt &&
            /^(?:WEBVTT(?:\s|$)|NOTE(?:\s|$)|STYLE(?:\s|$)|REGION(?:\s|$))/.test(
                lines[0],
            )
        )
            continue;
        const index = lines.findIndex((line) => line.includes("-->"));
        if (index < 0 || index > 1) continue;
        const match = lines[index].match(/^\s*(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/);
        if (match)
            addCue(
                cues,
                timestamp(match[1]),
                timestamp(match[2]),
                lines.slice(index + 1).join("\n"),
            );
    }
    return cues;
}

function parseAss(text) {
    const cues = [];
    let events = false;
    let format = [];
    for (const line of text.split("\n")) {
        const section = line.match(/^\s*\[([^\]]+)\]/);
        if (section) {
            events = section[1].toLowerCase() === "events";
            continue;
        }
        if (!events) continue;
        const formatMatch = line.match(/^\s*Format\s*:\s*(.*)$/i);
        if (formatMatch) {
            format = formatMatch[1]
                .split(",")
                .map((field) => field.trim().toLowerCase());
            continue;
        }
        const dialogue = line.match(/^\s*Dialogue\s*:\s*(.*)$/i);
        const textIndex = format.indexOf("text");
        const startIndex = format.indexOf("start");
        const endIndex = format.indexOf("end");
        if (!dialogue || textIndex < 0 || startIndex < 0 || endIndex < 0)
            continue;
        const fields = dialogue[1].split(",");
        if (fields.length < format.length) continue;
        const extra = fields.length - format.length;
        const content = fields
            .slice(textIndex, textIndex + extra + 1)
            .join(",");
        const field = (index) =>
            fields[index > textIndex ? index + extra : index];
        if (/\{[^}]*\\p[1-9]\d*\b[^}]*\}/i.test(content)) continue;
        const cleaned = content
            .replace(/\{[^}]*\}/g, "")
            .replace(/\\[Nn]/g, "\n")
            .replace(/\\h/g, " ");
        addCue(
            cues,
            timestamp(field(startIndex), true),
            timestamp(field(endIndex), true),
            cleaned,
        );
    }
    return cues;
}

export function parseSubtitles(text, ext) {
    if (typeof text !== "string" || typeof ext !== "string") return [];
    const normalized = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
    const kind = ext.toLowerCase();
    const cues =
        kind === "ass" || kind === "ssa"
            ? parseAss(normalized)
            : kind === "srt" || kind === "vtt"
            ? parseTimedBlocks(normalized, kind === "vtt")
            : [];
    return cues.sort((a, b) => a.start - b.start);
}
