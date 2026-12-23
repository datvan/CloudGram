import test from "node:test";
import assert from "node:assert/strict";
import {
    autoSubtitle,
    selectSubtitle,
    subtitleLabels,
    subtitlePreference,
} from "./selection.js";
import { languageName } from "./sidecar.js";

const track = (name, lang, forced = false) => ({
    record: { name },
    lang,
    forced,
});

test("labels distinguish unknown languages and colliding tracks", () => {
    const tracks = [
        track("a.srt", "vi"),
        track("b.vtt", "vi"),
        track("c.srt", "vi", true),
        track("d.srt", null),
    ];
    assert.deepEqual(subtitleLabels(tracks), [
        `${languageName("vi")} · file kèm · a.srt`,
        `${languageName("vi")} · file kèm · b.vtt`,
        `${languageName("vi")} · file kèm (bắt buộc)`,
        "Không rõ · file kèm · d.srt",
    ]);
});

test("auto-selection prefers non-forced matches and defaults to off", () => {
    const forced = track("a.srt", "vi", true);
    const normal = track("b.srt", "vi");
    assert.equal(autoSubtitle([forced, normal], "vi"), normal);
    assert.equal(autoSubtitle([forced], "vi"), forced);
    assert.equal(autoSubtitle([normal], "en"), null);
    assert.equal(autoSubtitle([normal], "off"), null);
    assert.equal(autoSubtitle([normal], undefined), null);
    const unknownForced = track("c.srt", null, true);
    const unknown = track("d.srt", null);
    assert.equal(autoSubtitle([unknownForced, unknown], "und"), unknown);
    assert.equal(autoSubtitle([unknownForced], "und"), unknownForced);
    assert.equal(autoSubtitle([unknown], "off"), null);
});

test("embedded labels and selection prefer sidecars", () => {
    const sidecar = {
        ...track("a.srt", "vi", true),
        record: { id: 1, name: "a.srt" },
    };
    const embedded = {
        embedded: true,
        id: 1,
        record: { id: 2 },
        lang: "vi",
        name: "SubtitleHandler",
        supported: true,
    };
    const duplicate = { ...embedded, id: 2 };
    const unsupported = {
        ...embedded,
        id: 3,
        supported: false,
        name: "Signs",
        forced: true,
    };
    assert.deepEqual(subtitleLabels([embedded, duplicate, unsupported]), [
        `${languageName("vi")} · trong file 1`,
        `${languageName("vi")} · trong file 2`,
        `${languageName("vi")} · trong file · Signs (bắt buộc) (chưa hỗ trợ)`,
    ]);
    assert.equal(autoSubtitle([embedded, sidecar], "vi"), sidecar);
    assert.equal(autoSubtitle([unsupported, embedded], "vi"), embedded);
    assert.equal(subtitlePreference(embedded, [embedded], "off"), "vi");
});

test("part sidecars take priority over whole sidecars", () => {
    const whole = { ...track("movie.vi.srt", "vi"), whole: true };
    const part = track("movie.part002.vi.srt", "vi", true);
    assert.equal(autoSubtitle([whole, part], "vi"), part);
});

test("manual choice carries whole sidecars across parts and otherwise uses preference", () => {
    const whole = {
        ...track("movie.vi.srt", "vi"),
        whole: true,
        record: { id: 1 },
    };
    const part = { ...track("movie.part002.vi.srt", "vi"), record: { id: 2 } };
    const choice = { visit: 0, group: 10, whole: true, key: "sidecar:1" };
    assert.equal(
        selectSubtitle(choice, 1, 10, 11, [whole, part], [], "vi"),
        whole,
    );
    assert.equal(selectSubtitle(choice, 1, 10, 11, [part], [], "vi"), part);
    assert.equal(
        selectSubtitle(
            { ...choice, whole: false },
            1,
            10,
            11,
            [whole, part],
            [],
            "vi",
        ),
        part,
    );
    assert.equal(
        selectSubtitle(
            { ...choice, key: "embedded:10:1", whole: false },
            1,
            10,
            11,
            [part],
            [],
            "vi",
        ),
        part,
    );
    assert.equal(
        selectSubtitle(choice, 1, 20, 11, [whole, part], [], "vi"),
        part,
    );
    assert.equal(
        selectSubtitle({ ...choice, key: null }, 0, 10, 10, [whole], [], "vi"),
        null,
    );
});

test("preference follows matched tracks, but not other files", () => {
    const known = { ...track("a.srt", "vi"), record: { id: 1 } };
    const unknown = { ...track("b.srt", null), record: { id: 2 } };
    const other = { ...track("c.srt", null), record: { id: 3 } };
    const matched = [known, unknown];
    assert.equal(subtitlePreference(known, matched, "off"), "vi");
    assert.equal(subtitlePreference(unknown, matched, "vi"), "und");
    assert.equal(subtitlePreference(other, matched, "vi"), "vi");
    assert.equal(subtitlePreference(other, matched, "off"), "off");
    assert.equal(subtitlePreference(null, matched, "und"), "off");
});
