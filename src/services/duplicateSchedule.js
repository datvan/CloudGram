// Vietnam has no daylight-saving changes: the scan window is 01:00–08:00 UTC+7.
export function nightWindow(now) {
    const local = new Date(now + 7 * 60 * 60 * 1000);
    const hour = local.getUTCHours();
    const day = local.toISOString().slice(0, 10);
    const end = Date.UTC(
        local.getUTCFullYear(),
        local.getUTCMonth(),
        local.getUTCDate(),
        1,
    );
    return { day, active: hour >= 1 && hour < 8, end };
}

export function startDuplicateSchedule({
    run,
    ready,
    loadCompleted,
    saveCompleted,
    onState,
    now = Date.now,
    every = setInterval,
    cancelEvery = clearInterval,
    later = setTimeout,
    cancelLater = clearTimeout,
    lock = (task) =>
        navigator.locks.request(
            "cloudgram:duplicate-scan",
            { ifAvailable: true },
            (held) => (held ? task() : undefined),
        ),
}) {
    let stopped = false;
    let active = false;
    let controller;
    let deadline;
    let retryAt = 0;
    const tick = async () => {
        const window = nightWindow(now());
        if (stopped || !window.active || !ready()) {
            controller?.abort();
            return;
        }
        if (active || loadCompleted() === window.day || now() < retryAt) return;
        active = true;
        try {
            await lock(async () => {
                if (
                    stopped ||
                    !ready() ||
                    !nightWindow(now()).active ||
                    loadCompleted() === window.day
                )
                    return;
                controller = new AbortController();
                deadline = later(
                    () => controller?.abort(),
                    Math.max(0, window.end - now()),
                );
                onState({ status: "running" });
                const result = await run({
                    signal: controller.signal,
                    onProgress: (progress) =>
                        onState({ status: "running", progress }),
                });
                if (stopped) return;
                if (
                    result.status === "complete" &&
                    !result.unscanned &&
                    !result.errors.length
                )
                    saveCompleted(window.day);
                onState({
                    status: result.status,
                    scanned: result.scanned,
                    total: result.total,
                    groups: result.groups.length,
                    errors: result.errors.length,
                });
            });
        } catch (error) {
            if (!stopped) onState({ status: "error", message: error.message });
        } finally {
            cancelLater(deadline);
            controller = undefined;
            active = false;
            retryAt = now() + 60_000;
        }
    };
    const timer = every(tick, 15_000);
    void tick();
    return () => {
        stopped = true;
        cancelEvery(timer);
        cancelLater(deadline);
        controller?.abort();
    };
}
