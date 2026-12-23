import test from "node:test";
import assert from "node:assert/strict";
import { findSidecars, languageName, normalizeLanguage } from "./sidecar.js";

const file = (name, extra = {}) => ({
    name,
    type: "file",
    file_id: 1,
    ...extra,
});

test("matches sidecars, languages, forced and multipart whole subtitles", () => {
    const names = [
        "movie.srt",
        "movie.vi.srt",
        "movie.en.forced.ass",
        "movie.pt-BR.vtt",
        "movie_vie.srt",
        "movie 2.srt",
    ];
    const records = names.map((name) => file(name));
    const result = findSidecars(file("movie.mkv"), records);
    assert.deepEqual(
        result.matched.map(({ record, lang, forced }) => [
            record.name,
            lang,
            forced,
        ]),
        [
            [names[0], null, false],
            [names[1], "vi", false],
            [names[2], "en", true],
            [names[3], "pt-BR", false],
            [names[4], "vi", false],
        ],
    );
    assert.deepEqual(result.others, [
        { record: records[5], lang: null, forced: false },
    ]);
    const parts = findSidecars(file("movie.part1.mkv"), [
        file("movie.srt"),
        file("movie.part1.en.vtt"),
    ]);
    assert.equal(parts.matched[0].whole, true);
    assert.equal(parts.matched[1].whole, undefined);
    assert.equal(parts.matched[1].lang, "en");
});

test("excludes subtitles belonging to other numbered parts", () => {
    const records = [
        file("movie.part001.vi.srt"),
        file("movie_part0001.en.srt"),
        file("movie.part02.srt"),
        file("movie.part002.vi.srt"),
        file("movie.vi.srt"),
    ];
    const part = findSidecars(file("movie.part002.mp4"), records);
    assert.deepEqual(
        part.others.map(({ record }) => record.name),
        [records[0].name, records[1].name, records[2].name],
    );
    assert.deepEqual(
        part.matched.map(({ record, whole }) => [record.name, whole]),
        [
            [records[3].name, undefined],
            [records[4].name, true],
        ],
    );
    const uncut = findSidecars(file("movie.mkv"), records);
    assert.deepEqual(
        uncut.others.map(({ record }) => record.name),
        records.slice(0, 4).map(({ name }) => name),
    );
    assert.deepEqual(
        uncut.matched.map(({ record }) => record.name),
        [records[4].name],
    );
});

test("recognizes language scripts and regions", () => {
    assert.equal(normalizeLanguage("zh-Hans"), "zh-Hans");
    assert.equal(normalizeLanguage("zh-hant-tw"), "zh-Hant-TW");
    assert.equal(normalizeLanguage("sr-Latn"), "sr-Latn");
    assert.equal(normalizeLanguage("zh-Hant-419"), "zh-Hant-419");
    assert.equal(normalizeLanguage("zh-Hant-extra"), null);
    assert.notEqual(languageName("zh-Hant"), "Không rõ");
    const { matched } = findSidecars(file("movie.mkv"), [
        file("movie.zh-Hant.srt"),
    ]);
    assert.equal(matched[0].lang, "zh-Hant");
});

test("filters inaccessible files and matches NFC case-insensitively", () => {
    const records = [
        file("Café.VI.SRT"),
        file("café.zzz.srt"),
        file("café.vtt", { trashedAt: 1 }),
        file("café.ass", { file_id: null }),
        file("café.srt", { type: "folder" }),
        file("café.txt"),
    ];
    const result = findSidecars(file("CAFE\u0301.mkv"), records);
    assert.deepEqual(
        result.matched.map((item) => item.lang),
        ["vi", null],
    );
    assert.deepEqual(result.others, []);
});

test("Vietnamese display names include bibliographic codes", () => {
    assert.equal(languageName("fre"), languageName("fr"));
    assert.equal(languageName("ger"), languageName("de"));
    assert.equal(languageName("chi"), languageName("zh"));
    assert.equal(languageName("und"), "Không rõ");
    assert.equal(languageName(""), "Không rõ");
    assert.equal(languageName("zzz"), "Không rõ");
});
