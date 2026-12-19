const keyFor = (username, option) =>
    `cloudgram:delete-pref:${JSON.stringify([username, option])}`;

export function readDeletePref(username, option, fallback = true) {
    try {
        const value = JSON.parse(
            localStorage.getItem(keyFor(username, option)),
        );
        return typeof value === "boolean" ? value : fallback;
    } catch {
        return fallback;
    }
}

export function writeDeletePref(username, option, value) {
    try {
        localStorage.setItem(keyFor(username, option), JSON.stringify(value));
    } catch {
        // Private mode; the choice just is not remembered.
    }
}
