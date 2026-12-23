import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Box,
    Button,
    FormControl,
    IconButton,
    InputLabel,
    MenuItem,
    Paper,
    Popper,
    Select,
    Typography,
} from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import {
    COLORS,
    DEFAULT_STYLE,
    EDGES,
    FONTS,
    SIZES,
} from "../../utils/subtitles/style.js";

export default function SubtitleStylePanel({
    anchor,
    container,
    controlHeight,
    style,
    onChange,
    onClose,
}) {
    const panel = useRef(null);
    const popup = useRef(null);
    const [playerSize, setPlayerSize] = useState({ width: 0, height: 0 });
    const [cueHeight, setCueHeight] = useState(0);
    const focusPanel = useCallback((node) => {
        panel.current = node;
        node?.focus({ preventScroll: true });
    }, []);
    useEffect(() => {
        if (!anchor || !container) return undefined;
        const cue = container.querySelector("[data-subtitle-cue-block]");
        const update = () => {
            setPlayerSize({
                width: container.clientWidth,
                height: container.clientHeight,
            });
            setCueHeight(cue?.offsetHeight ?? 0);
        };
        const observer = new ResizeObserver(update);
        observer.observe(container);
        if (cue) observer.observe(cue);
        update();
        return () => observer.disconnect();
    }, [anchor, container]);
    useEffect(() => {
        if (!anchor) return undefined;
        const pointerDown = (event) => {
            const target = event.target;
            if (
                panel.current?.contains(target) ||
                popup.current?.contains(target) ||
                (container?.contains(target) &&
                    target.closest("[data-subtitle-cue-block]"))
            )
                return;
            onClose();
        };
        const keyDown = (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        document.addEventListener("pointerdown", pointerDown, true);
        document.addEventListener("keydown", keyDown, true);
        return () => {
            document.removeEventListener("pointerdown", pointerDown, true);
            document.removeEventListener("keydown", keyDown, true);
        };
    }, [anchor, container, onClose]);
    const fields = [
        ["font", "Phông chữ", Object.keys(FONTS).map((x) => [x, x])],
        ["size", "Cỡ chữ", SIZES.map((x) => [x, `${x}%`])],
        [
            "color",
            "Màu chữ",
            Object.entries(COLORS).map(([label, value]) => [value, label]),
        ],
        ["opacity", "Độ mờ chữ", [25, 50, 75, 100].map((x) => [x, `${x}%`])],
        [
            "background",
            "Màu nền",
            [
                ["#080808", "Mặc định"],
                ...Object.entries(COLORS).map(([label, value]) => [
                    value,
                    label,
                ]),
            ],
        ],
        [
            "backgroundOpacity",
            "Độ mờ nền",
            [0, 25, 50, 75, 100].map((x) => [x, `${x}%`]),
        ],
        ["edge", "Viền chữ", Object.keys(EDGES).map((x) => [x, x])],
    ];
    const narrow = playerSize.width > 0 && playerSize.width < 500;
    return (
        <Popper
            open={Boolean(anchor)}
            anchorEl={anchor}
            container={container}
            placement="top-end"
            sx={{
                zIndex: 1300,
                ...(narrow && {
                    top: "0 !important",
                    left: "auto !important",
                    right: 0,
                    transform: "none !important",
                }),
            }}
        >
            <Paper
                ref={focusPanel}
                tabIndex={-1}
                onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Escape") onClose();
                }}
                sx={{
                    maxHeight: Math.max(
                        0,
                        playerSize.height -
                            controlHeight -
                            (narrow ? cueHeight : 0),
                    ),
                    boxSizing: "border-box",
                    overflowY: "auto",
                    width: 240,
                    p: 1.5,
                }}
            >
                <Box sx={{ display: "grid", gap: 1 }}>
                    <Box
                        sx={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                        }}
                    >
                        <Typography>Giao diện phụ đề</Typography>
                        <IconButton
                            size="small"
                            aria-label="Đóng"
                            onClick={onClose}
                        >
                            <CloseIcon fontSize="small" />
                        </IconButton>
                    </Box>
                    {fields.map(([key, label, options]) => (
                        <FormControl size="small" key={key} fullWidth>
                            <InputLabel id={`subtitle-${key}`}>
                                {label}
                            </InputLabel>
                            <Select
                                labelId={`subtitle-${key}`}
                                label={label}
                                value={style[key]}
                                onChange={(e) =>
                                    onChange({
                                        ...style,
                                        [key]: e.target.value,
                                    })
                                }
                                MenuProps={{
                                    container,
                                    PaperProps: { ref: popup },
                                    onKeyDown: (e) => {
                                        e.stopPropagation();
                                        if (e.key === "Escape") onClose();
                                    },
                                }}
                            >
                                {options.map(([value, name]) => (
                                    <MenuItem key={value} value={value}>
                                        {name}
                                    </MenuItem>
                                ))}
                            </Select>
                        </FormControl>
                    ))}
                    <Button onClick={() => onChange(DEFAULT_STYLE)}>
                        Về mặc định
                    </Button>
                </Box>
            </Paper>
        </Popper>
    );
}
SubtitleStylePanel.propTypes = {
    anchor: PropTypes.object,
    container: PropTypes.object,
    controlHeight: PropTypes.number.isRequired,
    style: PropTypes.object.isRequired,
    onChange: PropTypes.func.isRequired,
    onClose: PropTypes.func.isRequired,
};
