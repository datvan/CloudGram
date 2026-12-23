// Playback's urgent work always wins. A subtitle gets a reserved opportunity
// ahead of speculative reads, but leaves one connection free for playback.
export function nextStreamQueue({
    urgent,
    subtitle,
    ahead,
    idle,
    active,
    subtitleActive,
    idleActive,
    limit,
}) {
    if (active >= limit) return null;
    if (urgent) return "urgent";
    if (subtitle && !subtitleActive) {
        return active < limit - 1 ? "subtitle" : null;
    }
    if (ahead) return "ahead";
    if (idle && !idleActive && active < limit - 1) return "idle";
    return null;
}
