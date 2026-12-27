import { useEffect, useState } from "react";

import {
    Alert,
    Box,
    Button,
    LinearProgress,
    Stack,
    Typography,
} from "@mui/material";
import FileDownloadOutlinedIcon from "@mui/icons-material/FileDownloadOutlined";

import AuthShell from "../auth/AuthShell";
import { FileIcon } from "../../components/drive/FileIcon";
import { STREAM_GUARD } from "../../config/security";
import {
    api,
    describeError,
    getShareChunk,
    getShareSlice,
} from "../../services/api";
import { decryptMeta, importShareKey } from "../../services/shareCrypto";
import {
    createShareReader,
    shareMediaKind,
    shareStreamUrl,
    startShareStreaming,
} from "../../services/shareStream";
import { saveBlob } from "../../utils/downloadFile";
import { formatDateTime, formatSize } from "../../utils/format";

/**
 * The page behind a share link: no account, no Telegram. The key comes from
 * the #fragment, which the browser never sends anywhere, so the file is
 * decrypted here — streamed chunk-by-chunk for video/audio preview, or
 * assembled on demand for download.
 */
export default function SharePage() {
    const [state, setState] = useState({ phase: "loading" });
    const [progress, setProgress] = useState(null);
    const [streamState, setStreamState] = useState("idle"); // idle | starting | ready | unavailable
    const [mediaError, setMediaError] = useState(false);

    useEffect(() => {
        const id = window.location.pathname.split("/")[2];
        const secret = window.location.hash.slice(1);
        (async () => {
            if (!secret) {
                setState({
                    phase: "error",
                    text: "Link thiếu phần khoá sau dấu #. Hãy sao chép lại đầy đủ link.",
                });
                return;
            }
            try {
                const info = await api.publicShare(id);
                let key;
                let meta;
                try {
                    key = await importShareKey(secret);
                    meta = await decryptMeta(key, info.meta);
                } catch {
                    throw new Error(
                        "Link không đúng hoặc đã bị cắt mất một phần.",
                    );
                }
                const reader = createShareReader({
                    id,
                    info,
                    key,
                    meta,
                    fetchChunk: getShareChunk,
                    fetchSlice: getShareSlice,
                });
                const kind = shareMediaKind(meta);
                setState({ phase: "ready", id, info, meta, reader, kind });
            } catch (e) {
                setState({ phase: "error", text: describeError(e) });
            }
        })();
    }, []);

    useEffect(() => {
        if (state.phase !== "ready") return undefined;
        if (state.kind !== "video" && state.kind !== "audio") return undefined;
        if (!state.meta.size) return undefined;
        let cancelled = false;
        setStreamState("starting");
        setMediaError(false);
        const handle = startShareStreaming(
            state.reader,
            state.id,
            STREAM_GUARD,
        );
        handle.ready.then((ok) => {
            if (!cancelled) setStreamState(ok ? "ready" : "unavailable");
        });
        return () => {
            cancelled = true;
            handle.stop();
        };
    }, [state.phase, state.id, state.kind, state.meta, state.reader]);

    async function download() {
        const { meta, reader } = state;
        setProgress(0);
        setState((prev) => ({ ...prev, downloadError: null }));
        try {
            const blob = await reader.download((fraction) =>
                setProgress(fraction),
            );
            saveBlob(blob, meta.name);
            setProgress(null);
        } catch (e) {
            setProgress(null);
            setState((prev) => ({ ...prev, downloadError: describeError(e) }));
        }
    }

    if (state.phase === "loading") {
        return (
            <AuthShell title="Đang mở link…">
                <LinearProgress />
            </AuthShell>
        );
    }
    if (state.phase === "error") {
        return (
            <AuthShell title="Không mở được link">
                <Alert severity="error">{state.text}</Alert>
            </AuthShell>
        );
    }

    const { id, meta, info, kind } = state;
    const isMedia = (kind === "video" || kind === "audio") && meta.size > 0;
    const mediaSrc = isMedia ? shareStreamUrl(id, meta.name) : null;
    const record = { type: "file", name: meta.name, mime: meta.mime };
    return (
        <AuthShell
            title="Tệp được chia sẻ với bạn"
            maxWidth={kind === "video" ? 760 : 448}
        >
            <Stack spacing={2}>
                <Stack direction="row" spacing={2} alignItems="center">
                    <FileIcon record={record} size={40} />
                    <Box sx={{ minWidth: 0 }}>
                        <Typography sx={{ wordBreak: "break-word" }}>
                            {meta.name}
                        </Typography>
                        <Typography variant="body2" color="text.secondary">
                            {formatSize(meta.size)}
                        </Typography>
                    </Box>
                </Stack>
                {isMedia && streamState === "starting" && (
                    <Box>
                        <Typography
                            variant="body2"
                            color="text.secondary"
                            sx={{ mb: 0.5 }}
                        >
                            Đang chuẩn bị trình phát xem nhanh…
                        </Typography>
                        <LinearProgress />
                    </Box>
                )}
                {isMedia && streamState === "ready" && !mediaError && (
                    <Box
                        sx={{
                            borderRadius: 2,
                            overflow: "hidden",
                            bgcolor: kind === "video" ? "#000" : "action.hover",
                            p: kind === "audio" ? 1.5 : 0,
                        }}
                    >
                        {kind === "video" ? (
                            <video
                                controls
                                playsInline
                                preload="metadata"
                                src={mediaSrc}
                                onError={() => setMediaError(true)}
                                style={{
                                    display: "block",
                                    width: "100%",
                                    maxHeight: "65vh",
                                }}
                            />
                        ) : (
                            <audio
                                controls
                                preload="metadata"
                                src={mediaSrc}
                                onError={() => setMediaError(true)}
                                style={{ display: "block", width: "100%" }}
                            />
                        )}
                    </Box>
                )}
                {isMedia && (mediaError || streamState === "unavailable") && (
                    <Alert severity="info">
                        {mediaError
                            ? "Trình duyệt không phát trực tiếp được định dạng này — hãy bấm Tải xuống để xem."
                            : "Trình duyệt không bật chế độ xem nhanh (cần Service Worker) — hãy bấm Tải xuống để xem."}
                    </Alert>
                )}
                <Typography variant="body2" color="text.secondary">
                    {info.expiresAt
                        ? `Link hết hạn lúc ${formatDateTime(info.expiresAt)}.`
                        : "Link không có hạn dùng."}{" "}
                    Tệp được giải mã ngay trong trình duyệt của bạn.
                </Typography>
                {progress !== null && (
                    <LinearProgress
                        variant="determinate"
                        value={progress * 100}
                    />
                )}
                {state.downloadError && (
                    <Alert severity="error">{state.downloadError}</Alert>
                )}
                <Button
                    variant="contained"
                    startIcon={<FileDownloadOutlinedIcon />}
                    onClick={download}
                    disabled={progress !== null}
                    sx={{ alignSelf: "flex-start" }}
                >
                    {progress !== null
                        ? `Đang tải ${Math.round(progress * 100)}%`
                        : "Tải xuống"}
                </Button>
            </Stack>
        </AuthShell>
    );
}
