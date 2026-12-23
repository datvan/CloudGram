import { useEffect, useMemo, useRef, useState } from "react";
import { createRangeReader } from "../../services/convertSource.js";
import { childrenOf } from "../../utils/tree.js";
import {
    findSidecars,
    normalizeLanguage,
} from "../../utils/subtitles/sidecar.js";
import { readRange } from "../../services/stream.js";
import { openMkv } from "../../utils/subtitles/mkv.js";
import { openMp4 } from "../../utils/subtitles/mp4.js";
import { subtitleWindow } from "../../utils/subtitles/window.js";
import {
    selectSubtitle,
    subtitlePreference,
} from "../../utils/subtitles/selection.js";
import {
    cueText,
    decodeSubtitle,
    parseSubtitles,
    shiftCues,
} from "../../utils/subtitles/text.js";

const MAX_SIZE = 10 * 1024 * 1024;

function clearTrack(track) {
    track.mode = "hidden";
    while (track.cues?.length) track.removeCue(track.cues[0]);
    track.mode = "disabled";
}

export default function useSubtitles({
    record,
    records,
    video,
    active,
    preference,
    setPrefs,
    flash,
    visible,
    offset,
    group,
    menuOpen,
}) {
    const tracks = useMemo(
        () => findSidecars(record, childrenOf(records, record.parent)),
        [record, records],
    );
    const cache = useRef(new Map());
    const [containerState, setContainerState] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const [requested, setRequested] = useState(null);
    const recordRef = useRef(record);
    recordRef.current = record;
    useEffect(() => {
        if (menuOpen || (preference && preference !== "off"))
            setRequested(record.id);
    }, [record.id, menuOpen, preference]);
    useEffect(() => {
        const file = recordRef.current;
        const key = record.id;
        if (requested !== key || !/\.(mkv|webm|mp4|m4v|mov)$/i.test(file.name))
            return;
        let cancelled = false;
        let opening = cache.current.get(key);
        if (!opening) {
            const reader = createRangeReader(file, {
                readRange: (source, start, end) =>
                    readRange(source, start, end, { forSubtitle: true }),
            });
            const open = /\.(mkv|webm)$/i.test(file.name) ? openMkv : openMp4;
            opening = open(reader, file.size);
            cache.current.set(key, opening);
            opening.catch(() => {
                if (cache.current.get(key) === opening)
                    cache.current.delete(key);
            });
        }
        setContainerState({ id: key, loading: true });
        opening.then(
            (container) => {
                if (!cancelled) setContainerState({ id: key, container });
            },
            () => {
                if (!cancelled) setContainerState({ id: key, error: true });
            },
        );
        return () => {
            cancelled = true;
        };
    }, [record.id, requested, attempt]);
    const container =
        containerState?.id === record.id ? containerState.container : null;
    const embedded = useMemo(
        () =>
            (container?.tracks ?? []).map((item) => ({
                ...item,
                lang: normalizeLanguage(item.lang ?? ""),
                embedded: true,
                record,
            })),
        [container, record],
    );
    const matched = useMemo(
        () => [...tracks.matched, ...embedded],
        [tracks.matched, embedded],
    );
    const [choice, setChoice] = useState(null);
    const visit = useRef({ id: record.id, number: 0 });
    if (visit.current.id !== record.id)
        visit.current = { id: record.id, number: visit.current.number + 1 };
    const selected = selectSubtitle(
        choice,
        visit.current.number,
        group,
        record.id,
        matched,
        tracks.others,
        preference,
    );
    const trackMap = useRef(new WeakMap());
    const current = useRef(null);
    const identity = `${record.id}:${active}:${
        selected?.embedded
            ? `embedded:${selected.id}`
            : selected?.record.id ?? "off"
    }`;
    const latest = useRef(identity);
    latest.current = identity;
    const visibleRef = useRef(visible);
    visibleRef.current = visible;
    const selectedRef = useRef(selected);
    selectedRef.current = selected;
    const flashRef = useRef(flash);
    flashRef.current = flash;
    const loadOffset = selected?.whole ? offset : 0;
    const loadContainer = selected?.embedded ? container : null;

    useEffect(() => {
        const el = video.current;
        const selection = selectedRef.current;
        const sub = selection?.record;
        if (!el || !sub) return undefined;
        const map = trackMap.current;
        let cancelled = false;
        if (selection.embedded) {
            let loaded = null;
            let loading = null;
            let lookback = null;
            let retryAfter = 0;
            let reportedFailure = false;
            const seen = new Set();
            let track = map.get(el);
            if (!track) {
                track = el.addTextTrack("subtitles", "Phụ đề");
                map.set(el, track);
            }
            clearTrack(track);
            track.mode = "showing";
            current.current = track;
            flashRef.current("Đang tải phụ đề…");
            const update = async () => {
                if (loading || Date.now() < retryAfter) return;
                const window = subtitleWindow(el.currentTime, loaded);
                if (!window) return;
                const job = { window, controller: new AbortController() };
                loading = job;
                let success = false;
                if (window.replace) {
                    lookback?.abort();
                    lookback = null;
                    clearTrack(track);
                    track.mode = "showing";
                    seen.clear();
                    loaded = null;
                }
                const addCue = (cue, signal) => {
                    if (cancelled || signal.aborted) return;
                    const text = cueText(cue.raw, selection.format);
                    const start = Math.max(0, cue.start);
                    if (!text || cue.end <= start) return;
                    const key = JSON.stringify([start, cue.end, text]);
                    if (seen.has(key)) return;
                    seen.add(key);
                    const textCue = new VTTCue(start, cue.end, text);
                    textCue.line = visibleRef.current ? -5 : "auto";
                    track.addCue(textCue);
                };
                try {
                    const signal = job.controller.signal;
                    const cues = await loadContainer.load(
                        selection.id,
                        window.from,
                        window.to,
                        {
                            signal,
                            onCue: (cue) => addCue(cue, signal),
                            lookback: 0,
                        },
                    );
                    if (cancelled || loading !== job) return;
                    for (const cue of cues) addCue(cue, signal);
                    loaded = {
                        from: window.replace ? window.from : loaded.from,
                        to: window.to,
                    };
                    success = true;
                    if (window.replace && loadContainer.supportsFastSeek) {
                        const controller = new AbortController();
                        lookback = controller;
                        const addLookbackCue = (cue) =>
                            addCue(cue, controller.signal);
                        loadContainer
                            .load(
                                selection.id,
                                window.from,
                                window.from + 0.001,
                                {
                                    signal: controller.signal,
                                    onCue: addLookbackCue,
                                    lookback: 10,
                                },
                            )
                            .then((older) => {
                                for (const cue of older) addLookbackCue(cue);
                            })
                            .catch(() => {})
                            .finally(() => {
                                if (lookback === controller) lookback = null;
                            });
                    }
                } catch {
                    if (!cancelled && loading === job) {
                        if (!reportedFailure) {
                            flashRef.current("Không tải được phụ đề");
                            reportedFailure = true;
                        }
                        retryAfter = Date.now() + 5000;
                    }
                } finally {
                    if (loading === job) {
                        loading = null;
                        if (!cancelled && success) update();
                    }
                }
            };
            const seek = () => {
                lookback?.abort();
                lookback = null;
                if (
                    loading &&
                    (el.currentTime < loading.window.from ||
                        el.currentTime >= loading.window.to)
                ) {
                    loading.controller.abort();
                    loading = null;
                    retryAfter = 0;
                }
                update();
            };
            el.addEventListener("timeupdate", update);
            el.addEventListener("seeked", seek);
            update();
            return () => {
                cancelled = true;
                loading?.controller.abort();
                lookback?.abort();
                el.removeEventListener("timeupdate", update);
                el.removeEventListener("seeked", seek);
                clearTrack(track);
                if (current.current === track) current.current = null;
            };
        }
        (async () => {
            try {
                if (!Number.isFinite(sub.size) || sub.size > MAX_SIZE)
                    throw new Error("Subtitle too large");
                const bytes = await createRangeReader(sub, {
                    readRange: (source, start, end) =>
                        readRange(source, start, end, { isolated: true }),
                })(0, sub.size);
                const cues = parseSubtitles(
                    decodeSubtitle(bytes),
                    sub.name.split(".").pop(),
                );
                if (cancelled || latest.current !== identity) return;
                if (!cues.length) {
                    flashRef.current("Không tìm thấy nội dung phụ đề");
                    return;
                }
                let track = map.get(el);
                if (!track) {
                    track = el.addTextTrack("subtitles", "Phụ đề");
                    map.set(el, track);
                }
                clearTrack(track);
                track.mode = "hidden";
                for (const cue of shiftCues(cues, selection, loadOffset)) {
                    const textCue = new VTTCue(cue.start, cue.end, cue.text);
                    textCue.line = visibleRef.current ? -5 : "auto";
                    track.addCue(textCue);
                }
                current.current = track;
                track.mode = "showing";
            } catch {
                if (!cancelled && latest.current === identity)
                    flashRef.current("Không tải được phụ đề");
            }
        })();
        return () => {
            cancelled = true;
            const track = map.get(el);
            if (track) clearTrack(track);
            if (current.current === track) current.current = null;
        };
    }, [video, identity, loadOffset, loadContainer]);

    useEffect(() => {
        const track = current.current;
        if (!track?.cues) return;
        for (const cue of track.cues) cue.line = visible ? -5 : "auto";
    }, [visible, identity, offset]);

    const choose = (item) => {
        setChoice({
            visit: visit.current.number,
            group,
            whole: Boolean(item?.whole),
            key: item
                ? item.embedded
                    ? `embedded:${record.id}:${item.id}`
                    : `sidecar:${item.record.id}`
                : null,
        });
        setPrefs({
            subtitleLanguage: subtitlePreference(item, matched, preference),
        });
    };
    return {
        ...tracks,
        matched,
        selected,
        choose,
        loading: containerState?.id === record.id && containerState.loading,
        error: containerState?.id === record.id && containerState.error,
        retry: () => setAttempt((n) => n + 1),
    };
}
