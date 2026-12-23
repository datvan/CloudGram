import test from "node:test";
import assert from "node:assert/strict";
import { cueText, decodeSubtitle, parseSubtitles, shiftCues } from "./text.js";

test("only whole sidecars shift cues and clip at the part boundary", () => {
    const cues = [
        { start: 1, end: 3, text: "before" },
        { start: 3, end: 6, text: "overlap" },
        { start: 7, end: 9, text: "after" },
    ];
    assert.deepEqual(shiftCues(cues, { whole: true }, 4), [
        { start: 0, end: 2, text: "overlap" },
        { start: 3, end: 5, text: "after" },
    ]);
    assert.deepEqual(shiftCues(cues, { whole: true }, 6), [
        { start: 1, end: 3, text: "after" },
    ]);
    assert.deepEqual(shiftCues(cues, {}, 4), cues);
    assert.deepEqual(shiftCues(cues, { whole: true, embedded: true }, 4), cues);
});

test("embedded cue text cleans ASS and protects VTT", () => {
    assert.equal(
        cueText("0,0,Default,,0,0,0,,Hello\\Nworld, again", "ass"),
        "Hello\nworld, again",
    );
    assert.equal(cueText("0,0,Default,,0,0,0,,{\\p1}m 0 0", "ass"), "");
    assert.equal(cueText("A & B <i>text</i>", "tx3g"), "A &amp; B text");
});

test("decode BOMs, strict UTF-8 and Vietnamese windows-1258", () => {
    assert.equal(
        decodeSubtitle(Uint8Array.of(0xef, 0xbb, 0xbf, 65, 13, 10, 66)),
        "A\nB",
    );
    assert.equal(
        decodeSubtitle(Uint8Array.of(0xff, 0xfe, 65, 0, 13, 0, 66, 0)),
        "A\nB",
    );
    assert.equal(
        decodeSubtitle(Uint8Array.of(0xfe, 0xff, 0, 65, 0, 13, 0, 66)),
        "A\nB",
    );
    assert.equal(decodeSubtitle(new TextEncoder().encode("Việt")), "Việt");
    assert.equal(
        decodeSubtitle(
            Uint8Array.of(0x56, 0x69, 0xea, 0xf2, 0x74, 0x20, 0x4e, 0x61, 0x6d),
        ),
        "Việt Nam",
    );
    assert.equal(decodeSubtitle(Uint8Array.of(0xfe)), "₫");
});

test("SRT cues are sorted, sanitized and invalid intervals discarded", () => {
    const input =
        "1\n00:00:03,000 --> 00:00:04,000\n<b>Second</b> & text\n\n2\n00:00:01,000 --> 00:00:02,500\nFirst < incomplete\n\n3\n00:00:02,000 --> 00:00:02,000\nBad";
    assert.deepEqual(parseSubtitles(input, "srt"), [
        { start: 1, end: 2.5, text: "First &lt; incomplete" },
        { start: 3, end: 4, text: "Second &amp; text" },
    ]);
});

test("preserves cue entities while escaping other ampersands", () => {
    const input =
        "00:00:01.000 --> 00:00:02.000\n&amp; &lt; &gt; &nbsp; &lrm; &rlm; &unknown; & <";
    assert.deepEqual(parseSubtitles(input, "vtt"), [
        {
            start: 1,
            end: 2,
            text: "&amp; &lt; &gt; &nbsp; &lrm; &rlm; &amp;unknown; &amp; &lt;",
        },
    ]);
});

test("VTT ignores metadata and settings", () => {
    const input =
        "WEBVTT\n\nNOTE comment\nignored\n\nSTYLE\n::cue {}\n\nREGION\nid:r\n\ncue-id\n00:01.000 --> 00:02.000 align:start\n<v Bob>Hello</v>";
    assert.deepEqual(parseSubtitles(input, "vtt"), [
        { start: 1, end: 2, text: "Hello" },
    ]);
});

test("ASS and SSA respect event format, commas and drawing", () => {
    const input =
        "[Events]\nFormat: Layer, Text, End, Start\nDialogue: 0,{\\i1}Hello, world\\Nnext\\hline,0:00:03.00,0:00:01.00\nDialogue: 0,{\\p1}m 0 0,0:00:03.00,0:00:01.00\nDialogue: 0,bad,invalid,0:00:01.00";
    for (const ext of ["ass", "ssa"]) {
        assert.deepEqual(parseSubtitles(input, ext), [
            { start: 1, end: 3, text: "Hello, world\nnext line" },
        ]);
    }
});

test("final timed cues do not retain trailing newlines or blank lines", () => {
    for (const ext of ["srt", "vtt"]) {
        for (const ending of ["\n", "\n  \n", "\n\n\n"]) {
            assert.deepEqual(
                parseSubtitles(
                    `00:00:01.000 --> 00:00:02.000\nFirst\nSecond${ending}`,
                    ext,
                ),
                [{ start: 1, end: 2, text: "First\nSecond" }],
            );
        }
    }
});

test("junk never produces cues", () => {
    for (const ext of ["srt", "vtt", "ass", "ssa", "unknown"]) {
        assert.deepEqual(parseSubtitles("junk\n-->\n[]", ext), []);
        assert.deepEqual(parseSubtitles(null, ext), []);
    }
});
