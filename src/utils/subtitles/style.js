export const FONTS = {
    "Không chân": "Roboto, Arial, sans-serif",
    "Có chân": "Georgia, serif",
    "Đều nét": "monospace",
    "Viết tay": "cursive",
};
export const COLORS = {
    Trắng: "#ffffff",
    Vàng: "#ffff00",
    "Xanh lá": "#00ff00",
    "Xanh lơ": "#00ffff",
    "Xanh dương": "#0000ff",
    Hồng: "#ff00ff",
    Đỏ: "#ff0000",
    Đen: "#000000",
};
export const SIZES = [50, 75, 100, 125, 150, 200, 300];
export const EDGES = {
    Không: "none",
    "Bóng đổ": "2px 2px 3px #000",
    Viền: "-1px -1px #000, 1px -1px #000, -1px 1px #000, 1px 1px #000",
    Nổi: "1px 1px #000, -1px -1px #fff",
    Chìm: "-1px -1px #000, 1px 1px #fff",
};
export const DEFAULT_STYLE = {
    font: "Không chân",
    size: 100,
    color: "#ffffff",
    opacity: 100,
    background: "#080808",
    backgroundOpacity: 75,
    edge: "Không",
};
const choices = {
    font: Object.keys(FONTS),
    size: SIZES,
    color: Object.values(COLORS),
    opacity: [25, 50, 75, 100],
    background: [...Object.values(COLORS), "#080808"],
    backgroundOpacity: [0, 25, 50, 75, 100],
    edge: Object.keys(EDGES),
};
export function validStyle(value) {
    return Object.fromEntries(
        Object.keys(DEFAULT_STYLE).map((key) => [
            key,
            choices[key].includes(value?.[key])
                ? value[key]
                : DEFAULT_STYLE[key],
        ]),
    );
}
function rgba(hex, opacity) {
    return `rgba(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(
        hex.slice(3, 5),
        16,
    )}, ${parseInt(hex.slice(5, 7), 16)}, ${opacity / 100})`;
}
export function styleCss(style) {
    const s = validStyle(style);
    return {
        fontFamily: FONTS[s.font],
        fontSize: `calc(clamp(13px, min(4.8cqh, 3cqw), 48px) * ${
            s.size / 100
        })`,
        color: rgba(s.color, s.opacity),
        backgroundColor: rgba(s.background, s.backgroundOpacity),
        textShadow: EDGES[s.edge],
    };
}
export function stepSize(size, direction) {
    const index = SIZES.indexOf(validStyle({ size }).size);
    return SIZES[
        Math.max(0, Math.min(SIZES.length - 1, index + Math.sign(direction)))
    ];
}
