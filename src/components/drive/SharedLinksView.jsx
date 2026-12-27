import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";

import {
    Alert,
    Box,
    Button,
    Chip,
    Collapse,
    Divider,
    IconButton,
    LinearProgress,
    Paper,
    Stack,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableRow,
    Tooltip,
    Typography,
} from "@mui/material";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import LinkOutlinedIcon from "@mui/icons-material/LinkOutlined";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import PublicOutlinedIcon from "@mui/icons-material/PublicOutlined";
import RefreshIcon from "@mui/icons-material/Refresh";
import VisibilityOutlinedIcon from "@mui/icons-material/VisibilityOutlined";

import { FileIcon } from "./FileIcon";
import { api, describeError } from "../../services/api";
import { flush, update } from "../../services/drive";
import { isExpired, shareLink } from "../../services/shares";
import { formatDateTime, formatSize } from "../../utils/format";

const regionNames =
    typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function"
        ? new Intl.DisplayNames(["vi"], { type: "region" })
        : null;

function countryLabel(code) {
    if (!code) return "Không rõ";
    if (code === "T1") return "Mạng Tor";
    try {
        return regionNames?.of(code) || code;
    } catch {
        return code;
    }
}

/**
 * Self-contained inline SVG flags (works on Windows Chromium where Unicode
 * regional indicator emojis render as plain letters, and satisfies strict CSP).
 */
function CountryFlag({ code }) {
    const cc = String(code || "").toUpperCase();
    const box = {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 22,
        height: 15,
        borderRadius: 0.5,
        overflow: "hidden",
        flexShrink: 0,
        border: "1px solid rgba(128,128,128,0.28)",
    };

    const svg = (children) => (
        <Box component="span" sx={box} aria-hidden="true">
            <svg viewBox="0 0 24 16" width="22" height="15">
                {children}
            </svg>
        </Box>
    );

    switch (cc) {
        case "VN":
            return svg(
                <>
                    <rect width="24" height="16" fill="#da251d" />
                    <polygon
                        fill="#ff0"
                        points="12,3 13.4,7.2 17.8,7.2 14.2,9.8 15.6,14 12,11.4 8.4,14 9.8,9.8 6.2,7.2 10.6,7.2"
                    />
                </>,
            );
        case "US":
            return svg(
                <>
                    <rect width="24" height="16" fill="#fff" />
                    {[0, 2.46, 4.92, 7.38, 9.84, 12.3, 14.76].map((y) => (
                        <rect
                            key={y}
                            y={y}
                            width="24"
                            height="1.23"
                            fill="#b22234"
                        />
                    ))}
                    <rect width="10" height="8.6" fill="#3c3b6e" />
                </>,
            );
        case "SG":
            return svg(
                <>
                    <rect width="24" height="8" fill="#ef3340" />
                    <rect y="8" width="24" height="8" fill="#fff" />
                    <circle cx="6.2" cy="4" r="2.6" fill="#fff" />
                    <circle cx="7.2" cy="4" r="2.2" fill="#ef3340" />
                </>,
            );
        case "JP":
            return svg(
                <>
                    <rect width="24" height="16" fill="#fff" />
                    <circle cx="12" cy="8" r="4.5" fill="#bc002d" />
                </>,
            );
        case "KR":
            return svg(
                <>
                    <rect width="24" height="16" fill="#fff" />
                    <circle cx="12" cy="8" r="4" fill="#cd2e3a" />
                    <path
                        d="M8,8 A4,4 0 0,0 16,8 A2,2 0 0,1 12,8 A2,2 0 0,0 8,8 Z"
                        fill="#0047a0"
                    />
                </>,
            );
        case "GB":
            return svg(
                <>
                    <rect width="24" height="16" fill="#012169" />
                    <path
                        d="M0,0 L24,16 M24,0 L0,16"
                        stroke="#fff"
                        strokeWidth="3"
                    />
                    <path
                        d="M0,0 L24,16 M24,0 L0,16"
                        stroke="#c8102e"
                        strokeWidth="1.4"
                    />
                    <path
                        d="M12,0 V16 M0,8 H24"
                        stroke="#fff"
                        strokeWidth="4.5"
                    />
                    <path
                        d="M12,0 V16 M0,8 H24"
                        stroke="#c8102e"
                        strokeWidth="2.5"
                    />
                </>,
            );
        case "DE":
            return svg(
                <>
                    <rect width="24" height="5.33" fill="#000" />
                    <rect y="5.33" width="24" height="5.34" fill="#dd0000" />
                    <rect y="10.67" width="24" height="5.33" fill="#ffce00" />
                </>,
            );
        case "FR":
            return svg(
                <>
                    <rect width="8" height="16" fill="#0055a4" />
                    <rect x="8" width="8" height="16" fill="#fff" />
                    <rect x="16" width="8" height="16" fill="#ef4135" />
                </>,
            );
        case "AU":
            return svg(
                <>
                    <rect width="24" height="16" fill="#00008b" />
                    <path
                        d="M0,0 L11,7 M11,0 L0,7"
                        stroke="#fff"
                        strokeWidth="1.4"
                    />
                    <path
                        d="M5.5,0 V7 M0,3.5 H11"
                        stroke="#fff"
                        strokeWidth="2.2"
                    />
                    <path
                        d="M5.5,0 V7 M0,3.5 H11"
                        stroke="#ff0000"
                        strokeWidth="1.2"
                    />
                    <circle cx="18" cy="5" r="1" fill="#fff" />
                    <circle cx="16" cy="10" r="1" fill="#fff" />
                    <circle cx="20" cy="11" r="1" fill="#fff" />
                </>,
            );
        case "CA":
            return svg(
                <>
                    <rect width="6" height="16" fill="#ff0000" />
                    <rect x="6" width="12" height="16" fill="#fff" />
                    <rect x="18" width="6" height="16" fill="#ff0000" />
                    <circle cx="12" cy="8" r="2.6" fill="#ff0000" />
                </>,
            );
        case "TW":
            return svg(
                <>
                    <rect width="24" height="16" fill="#fe0000" />
                    <rect width="12" height="8" fill="#000095" />
                    <circle cx="6" cy="4" r="2.2" fill="#fff" />
                </>,
            );
        case "HK":
            return svg(
                <>
                    <rect width="24" height="16" fill="#de2910" />
                    <circle cx="12" cy="8" r="3" fill="#fff" />
                </>,
            );
        case "TH":
            return svg(
                <>
                    <rect width="24" height="16" fill="#a51931" />
                    <rect y="2.6" width="24" height="10.8" fill="#f4f5f8" />
                    <rect y="5.2" width="24" height="5.6" fill="#2d2a4a" />
                </>,
            );
        case "ID":
            return svg(
                <>
                    <rect width="24" height="8" fill="#ce1126" />
                    <rect y="8" width="24" height="8" fill="#fff" />
                </>,
            );
        case "MY":
            return svg(
                <>
                    <rect width="24" height="16" fill="#fff" />
                    {[0, 3.2, 6.4, 9.6, 12.8].map((y) => (
                        <rect
                            key={y}
                            y={y}
                            width="24"
                            height="1.6"
                            fill="#cc0001"
                        />
                    ))}
                    <rect width="11" height="8" fill="#010066" />
                    <circle cx="5.2" cy="4" r="2.2" fill="#fc0" />
                </>,
            );
        case "PH":
            return svg(
                <>
                    <rect width="24" height="8" fill="#0038a8" />
                    <rect y="8" width="24" height="8" fill="#ce1126" />
                    <polygon points="0,0 10,8 0,16" fill="#fff" />
                    <circle cx="3.6" cy="8" r="1.8" fill="#fcd116" />
                </>,
            );
        case "IN":
            return svg(
                <>
                    <rect width="24" height="5.33" fill="#ff9933" />
                    <rect y="5.33" width="24" height="5.34" fill="#fff" />
                    <rect y="10.67" width="24" height="5.33" fill="#138808" />
                    <circle cx="12" cy="8" r="1.8" fill="#000080" />
                </>,
            );
        case "CN":
            return svg(
                <>
                    <rect width="24" height="16" fill="#de2910" />
                    <circle cx="5.5" cy="4.5" r="2.1" fill="#ffde00" />
                </>,
            );
        case "NL":
            return svg(
                <>
                    <rect width="24" height="5.33" fill="#ae1c28" />
                    <rect y="5.33" width="24" height="5.34" fill="#fff" />
                    <rect y="10.67" width="24" height="5.33" fill="#21468b" />
                </>,
            );
        case "RU":
            return svg(
                <>
                    <rect width="24" height="5.33" fill="#fff" />
                    <rect y="5.33" width="24" height="5.34" fill="#0039a6" />
                    <rect y="10.67" width="24" height="5.33" fill="#d52b1e" />
                </>,
            );
        default:
            return cc ? (
                <Box
                    component="span"
                    sx={{
                        ...box,
                        bgcolor: "action.selected",
                        fontSize: 9,
                        fontWeight: 700,
                        letterSpacing: 0.3,
                        color: "text.primary",
                    }}
                >
                    {cc.slice(0, 2)}
                </Box>
            ) : (
                <PublicOutlinedIcon
                    sx={{ fontSize: 16, color: "text.secondary" }}
                />
            );
    }
}

CountryFlag.propTypes = {
    code: PropTypes.string,
};

function modeLabel(mode) {
    if (mode === "ingest") return "Gateway";
    if (mode === "forward") return "Chuyển tiếp";
    return "VPS";
}

export default function SharedLinksView({ records, onNotice }) {
    const [shares, setShares] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [busyId, setBusyId] = useState(null);
    const [expanded, setExpanded] = useState({});

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const data = await api.listShares();
            const list = [...(data.shares ?? [])].sort(
                (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
            );
            setShares(list);
        } catch (e) {
            setError(describeError(e));
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        load();
    }, [load]);

    const recordByShareId = useMemo(() => {
        const map = new Map();
        for (const r of records) {
            if (r.share?.id && !r.deleted) map.set(r.share.id, r);
        }
        return map;
    }, [records]);

    const totals = useMemo(() => {
        let views = 0;
        const ips = new Set();
        for (const s of shares) {
            views += s.views ?? 0;
            for (const entry of s.access ?? []) {
                if (entry.ip) ips.add(entry.ip);
            }
        }
        return { count: shares.length, views, uniqueIps: ips.size };
    }, [shares]);

    async function copyUrl(record) {
        const url = shareLink(record.share);
        try {
            await navigator.clipboard.writeText(url);
            onNotice?.("Đã sao chép link chia sẻ.");
        } catch {
            onNotice?.(url);
        }
    }

    async function revoke(share) {
        setBusyId(share.id);
        setError(null);
        try {
            await api.deleteShare(share.id);
            const matched = recordByShareId.get(share.id);
            if (matched) {
                update(matched.id, { share: null }, { immediate: true });
                await flush().catch(() => {});
            }
            setShares((prev) => prev.filter((item) => item.id !== share.id));
            onNotice?.("Đã thu hồi link chia sẻ.");
        } catch (e) {
            setError(describeError(e));
        } finally {
            setBusyId(null);
        }
    }

    const toggleExpand = (id) =>
        setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

    return (
        <Box
            sx={{
                display: "flex",
                flexDirection: "column",
                flex: 1,
                minHeight: 0,
            }}
        >
            <Stack
                direction="row"
                alignItems="center"
                spacing={1}
                sx={{ px: { xs: 2, md: 3 }, pt: 2, pb: 1, minHeight: 64 }}
            >
                <Typography
                    variant="h5"
                    component="h1"
                    sx={{ fontWeight: 400, flex: 1 }}
                >
                    Link chia sẻ
                </Typography>
                <Tooltip title="Tải lại thống kê">
                    <span>
                        <IconButton onClick={load} disabled={loading}>
                            <RefreshIcon />
                        </IconButton>
                    </span>
                </Tooltip>
            </Stack>

            <Stack
                direction="row"
                spacing={1}
                flexWrap="wrap"
                useFlexGap
                sx={{ px: { xs: 2, md: 3 }, pb: 1.5 }}
            >
                <Chip
                    size="small"
                    icon={<LinkOutlinedIcon />}
                    label={`${totals.count} link`}
                    variant="outlined"
                />
                <Chip
                    size="small"
                    icon={<VisibilityOutlinedIcon />}
                    label={`${totals.views} lượt xem`}
                    variant="outlined"
                />
                <Chip
                    size="small"
                    icon={<PublicOutlinedIcon />}
                    label={`${totals.uniqueIps} IP duy nhất`}
                    variant="outlined"
                />
            </Stack>

            {loading && <LinearProgress />}

            <Box
                sx={{
                    flex: 1,
                    minHeight: 0,
                    overflow: "auto",
                    px: { xs: 2, md: 3 },
                    pb: 3,
                }}
            >
                {error && (
                    <Alert severity="error" sx={{ mb: 2 }}>
                        {error}
                    </Alert>
                )}

                {!loading && !shares.length && !error && (
                    <Stack
                        alignItems="center"
                        justifyContent="center"
                        spacing={1}
                        sx={{ py: 10, color: "text.secondary" }}
                    >
                        <LinkOutlinedIcon sx={{ fontSize: 44, opacity: 0.4 }} />
                        <Typography>Chưa có link chia sẻ nào.</Typography>
                        <Typography variant="body2">
                            Bấm chuột phải vào tệp rồi chọn “Chia sẻ” để tạo
                            link.
                        </Typography>
                    </Stack>
                )}

                <Stack spacing={1.5}>
                    {shares.map((share) => {
                        const record = recordByShareId.get(share.id);
                        const expired = isExpired(share);
                        const access = share.access ?? [];
                        const isOpen =
                            expanded[share.id] ??
                            (access.length > 0 && shares.length <= 5);
                        const url = record?.share
                            ? shareLink(record.share)
                            : null;
                        const fileRecord = record ?? {
                            type: "file",
                            name: `Link ${share.id.slice(0, 8)}…`,
                            mime: "application/octet-stream",
                        };
                        return (
                            <Paper
                                key={share.id}
                                variant="outlined"
                                sx={{ p: 2, borderRadius: 3 }}
                            >
                                <Stack
                                    direction={{ xs: "column", sm: "row" }}
                                    spacing={1.5}
                                    alignItems={{
                                        xs: "flex-start",
                                        sm: "center",
                                    }}
                                >
                                    <Stack
                                        direction="row"
                                        spacing={1.5}
                                        alignItems="center"
                                        sx={{ flex: 1, minWidth: 0 }}
                                    >
                                        <FileIcon
                                            record={fileRecord}
                                            size={32}
                                        />
                                        <Box sx={{ minWidth: 0, flex: 1 }}>
                                            <Typography
                                                noWrap
                                                sx={{ fontWeight: 500 }}
                                                title={fileRecord.name}
                                            >
                                                {fileRecord.name}
                                            </Typography>
                                            <Stack
                                                direction="row"
                                                spacing={1}
                                                flexWrap="wrap"
                                                useFlexGap
                                                alignItems="center"
                                                sx={{ mt: 0.5 }}
                                            >
                                                <Typography
                                                    variant="caption"
                                                    color="text.secondary"
                                                >
                                                    {formatSize(
                                                        share.size ?? 0,
                                                    )}
                                                </Typography>
                                                <Chip
                                                    size="small"
                                                    label={modeLabel(
                                                        share.mode,
                                                    )}
                                                    sx={{ height: 20 }}
                                                />
                                                <Chip
                                                    size="small"
                                                    color={
                                                        expired
                                                            ? "warning"
                                                            : "default"
                                                    }
                                                    variant="outlined"
                                                    label={
                                                        expired
                                                            ? "Đã hết hạn"
                                                            : share.expiresAt
                                                            ? `Hết hạn ${formatDateTime(
                                                                  share.expiresAt,
                                                              )}`
                                                            : "Không thời hạn"
                                                    }
                                                    sx={{ height: 20 }}
                                                />
                                                <Chip
                                                    size="small"
                                                    icon={
                                                        <VisibilityOutlinedIcon
                                                            sx={{
                                                                fontSize: 14,
                                                            }}
                                                        />
                                                    }
                                                    label={`${
                                                        share.views ?? 0
                                                    } lượt xem`}
                                                    color={
                                                        share.views
                                                            ? "primary"
                                                            : "default"
                                                    }
                                                    variant={
                                                        share.views
                                                            ? "outlined"
                                                            : "filled"
                                                    }
                                                    sx={{ height: 20 }}
                                                />
                                            </Stack>
                                        </Box>
                                    </Stack>

                                    <Stack
                                        direction="row"
                                        spacing={0.5}
                                        alignItems="center"
                                    >
                                        {url && (
                                            <>
                                                <Tooltip title="Sao chép link">
                                                    <IconButton
                                                        size="small"
                                                        onClick={() =>
                                                            copyUrl(record)
                                                        }
                                                    >
                                                        <ContentCopyIcon fontSize="small" />
                                                    </IconButton>
                                                </Tooltip>
                                                <Tooltip title="Mở trang xem">
                                                    <IconButton
                                                        size="small"
                                                        component="a"
                                                        href={url}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                    >
                                                        <OpenInNewIcon fontSize="small" />
                                                    </IconButton>
                                                </Tooltip>
                                            </>
                                        )}
                                        {access.length > 0 && (
                                            <Button
                                                size="small"
                                                onClick={() =>
                                                    toggleExpand(share.id)
                                                }
                                                endIcon={
                                                    isOpen ? (
                                                        <ExpandLessIcon />
                                                    ) : (
                                                        <ExpandMoreIcon />
                                                    )
                                                }
                                            >
                                                {access.length} IP
                                            </Button>
                                        )}
                                        <Tooltip title="Thu hồi link">
                                            <span>
                                                <IconButton
                                                    size="small"
                                                    color="error"
                                                    disabled={
                                                        busyId === share.id
                                                    }
                                                    onClick={() =>
                                                        revoke(share)
                                                    }
                                                >
                                                    <DeleteOutlineIcon fontSize="small" />
                                                </IconButton>
                                            </span>
                                        </Tooltip>
                                    </Stack>
                                </Stack>

                                <Collapse in={isOpen && access.length > 0}>
                                    <Divider sx={{ my: 1.5 }} />
                                    <Table size="small">
                                        <TableHead>
                                            <TableRow>
                                                <TableCell>Quốc gia</TableCell>
                                                <TableCell>
                                                    Địa chỉ IP
                                                </TableCell>
                                                <TableCell align="right">
                                                    Lượt xem
                                                </TableCell>
                                                <TableCell align="right">
                                                    Lần gần nhất
                                                </TableCell>
                                            </TableRow>
                                        </TableHead>
                                        <TableBody>
                                            {access.map((entry) => (
                                                <TableRow
                                                    key={entry.ip}
                                                    sx={{
                                                        "&:last-child td": {
                                                            border: 0,
                                                        },
                                                    }}
                                                >
                                                    <TableCell>
                                                        <Stack
                                                            direction="row"
                                                            spacing={1}
                                                            alignItems="center"
                                                        >
                                                            <CountryFlag
                                                                code={
                                                                    entry.country
                                                                }
                                                            />
                                                            <Typography variant="body2">
                                                                {countryLabel(
                                                                    entry.country,
                                                                )}
                                                            </Typography>
                                                        </Stack>
                                                    </TableCell>
                                                    <TableCell
                                                        sx={{
                                                            fontFamily:
                                                                "monospace",
                                                            fontSize: 13,
                                                        }}
                                                    >
                                                        {entry.ip}
                                                    </TableCell>
                                                    <TableCell align="right">
                                                        {entry.views ?? 1}
                                                    </TableCell>
                                                    <TableCell align="right">
                                                        {formatDateTime(
                                                            entry.lastAt,
                                                        )}
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </Collapse>
                            </Paper>
                        );
                    })}
                </Stack>
            </Box>
        </Box>
    );
}

SharedLinksView.propTypes = {
    records: PropTypes.arrayOf(PropTypes.object).isRequired,
    onNotice: PropTypes.func,
};
