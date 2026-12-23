const clamp = (value, min, max) =>
    Math.min(Math.max(value, min), Math.max(min, max));

export function validPosition(position) {
    return position &&
        typeof position === "object" &&
        Number.isFinite(position.x) &&
        position.x >= 0 &&
        position.x <= 1 &&
        Number.isFinite(position.y) &&
        position.y >= 0 &&
        position.y <= 1 &&
        (position.edge === "top" || position.edge === "bottom")
        ? { x: position.x, y: position.y, edge: position.edge }
        : null;
}

export function clampBlock(left, top, player, block) {
    return {
        left: clamp(left, 0, player.width - block.width),
        top: clamp(top, 0, player.height - block.height),
    };
}

export function locateBlock(position, player, block, controls = 0) {
    const left = (position?.x ?? 0.5) * player.width - block.width / 2;
    const top = position
        ? position.y * player.height -
          (position.edge === "bottom" ? block.height : 0)
        : player.height * 0.98 - block.height;
    const result = clampBlock(left, top, player, block);
    if (controls > 0 && result.top + block.height > player.height - controls) {
        result.top = Math.max(0, player.height - controls - block.height);
    }
    return result;
}

export function saveBlock(left, top, player, block) {
    const rect = clampBlock(left, top, player, block);
    const edge =
        rect.top + block.height / 2 >= player.height / 2 ? "bottom" : "top";
    return {
        x: (rect.left + block.width / 2) / player.width,
        y: (rect.top + (edge === "bottom" ? block.height : 0)) / player.height,
        edge,
    };
}
