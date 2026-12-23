export function subtitleWindow(time, loaded) {
    if (!loaded || time < loaded.from || time >= loaded.to)
        return { from: time, to: time + 15, replace: true };
    if (time >= loaded.to - 20)
        return { from: loaded.to, to: time + 30, replace: false };
    return null;
}
