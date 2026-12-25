import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";

import {
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    Stack,
    Typography,
} from "@mui/material";

import { startRelay } from "../../services/externalPlayer";
import MiniTask from "./MiniTask";

/** A playlist file opens in whatever player the user has set for .m3u */
function downloadPlaylist(name, url) {
    const blob = new Blob([`#EXTM3U\n${url}\n`], {
        type: "audio/x-mpegurl",
    });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${name.replace(/\.[^.]+$/, "")}.m3u`;
    link.click();
    URL.revokeObjectURL(link.href);
}

/**
 * Play a video in PotPlayer, VLC or mpv on this computer. The server keeps a
 * short cache and gives an address; nothing is installed here. Closing the
 * dialog leaves the video playing; "Dừng" ends it and clears the cache.
 */
export default function ExternalPlayerDialog({
    item,
    open,
    onExpand,
    onMinimize,
    onClose,
    onAttention,
}) {
    // { url, stop } once ready
    const [session, setSession] = useState(null);
    const [error, setError] = useState("");
    const [copied, setCopied] = useState(false);
    const [copyError, setCopyError] = useState("");
    const [status, setStatus] = useState(null);
    const stopping = useRef(false);
    const pending = useRef(null);
    const attention = useRef(onAttention);
    attention.current = onAttention;

    useEffect(() => {
        if (!item) return undefined;
        let live = true;
        setSession(null);
        setError("");
        setCopied(false);
        const entry =
            pending.current?.item === item
                ? pending.current
                : { item, promise: startRelay(item), users: 0 };
        pending.current = entry;
        entry.users += 1;
        entry.promise.then(
            (made) => {
                if (live && !stopping.current) setSession(made);
            },
            (err) => {
                if (live && !stopping.current) {
                    setError(err.message);
                    attention.current();
                }
            },
        );
        return () => {
            live = false;
            entry.users -= 1;
            queueMicrotask(() => {
                if (!entry.users && !stopping.current) {
                    entry.promise.then(
                        (made) => made.stop(),
                        () => {},
                    );
                }
            });
        };
    }, [item]);

    useEffect(() => {
        if (!session) return undefined;
        const tick = () => setStatus(session.status());
        tick();
        const timer = setInterval(tick, 1000);
        return () => clearInterval(timer);
    }, [session]);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(session.url);
            setCopied(true);
        } catch {
            setCopyError(
                "Không sao chép được, hãy chọn địa chỉ và sao chép tay.",
            );
        }
    };
    const stop = async () => {
        if (stopping.current) return;
        stopping.current = true;
        try {
            const made = session ?? (await pending.current?.promise);
            if (made) await made.stop();
        } catch {
            // Preparation failed before a session was created.
        }
        onClose();
    };
    const ended = Boolean(status?.stopped);
    const busy = !error && !ended;

    const text = { variant: "body2", color: "text.secondary" };
    let body;
    if (error)
        body = (
            <Typography variant="body2" color="error">
                {error}
            </Typography>
        );
    else if (ended) body = <Typography {...text}>Đã dừng phát.</Typography>;
    else if (!session)
        body = <Typography {...text}>Đang chuẩn bị...</Typography>;
    else
        body = (
            <Stack spacing={1} alignItems="flex-start">
                <Typography {...text}>
                    Video chạy ngay, tua được, không cần tải cả tệp. Giữ tab
                    CloudGram này mở và đừng để trình phát che kín cửa sổ trình
                    duyệt (Chrome làm chậm tab bị che) trong lúc xem: video được
                    đọc từ Telegram qua tab này, rồi đi qua máy chủ CloudGram
                    (chưa mã hoá) tới trình phát. Máy chủ chỉ giữ một đoạn ngắn
                    và xoá khi bạn dừng hoặc đóng tab.
                </Typography>
                <Button
                    variant="contained"
                    size="small"
                    href={`potplayer://${session.url}`}
                >
                    Mở bằng PotPlayer
                </Button>
                <Button
                    size="small"
                    onClick={() => downloadPlaylist(item.name, session.url)}
                >
                    Tải danh sách phát (.m3u) cho VLC, mpv
                </Button>
                <Button size="small" onClick={copy}>
                    {copied ? "Đã sao chép" : "Sao chép địa chỉ"}
                </Button>
                {copyError && (
                    <Typography color="error">{copyError}</Typography>
                )}
                {status && (
                    <Typography {...text}>
                        Đã gửi {status.sent} đoạn (2 MB), {status.alive} luồng
                        đang chờ yêu cầu. Đang đọc {status.reading} đoạn từ
                        Telegram
                        {status.reading
                            ? `, lâu nhất ${status.seconds} giây`
                            : ""}
                        .{status.online ? "" : " Telegram đang mất kết nối."}
                        {` [Telegram: ${status.queue.active} đang chạy, ${
                            status.queue.waiting
                        } chờ; chờ nối ${status.flight.sender}, chờ trả lời ${
                            status.flight.invoke
                        }${status.trouble ? `; ${status.trouble}` : ""}]`}
                        {status.error ? ` Lỗi gần nhất: ${status.error}` : ""}
                    </Typography>
                )}
                <Typography {...text}>
                    Hoặc dán địa chỉ vào PotPlayer (Ctrl+U) hay VLC (Ctrl+N). Ai
                    có địa chỉ này đều xem được cho tới khi bạn dừng.
                </Typography>
            </Stack>
        );

    return (
        <>
            {!open && (
                <MiniTask
                    title="Trình phát ngoài"
                    text={
                        error ||
                        (ended
                            ? "Đã dừng phát."
                            : `${item.name} ${
                                  !session
                                      ? "đang chuẩn bị…"
                                      : status?.online === false
                                      ? "mất kết nối Telegram"
                                      : "đang phát"
                              }`)
                    }
                    error={Boolean(error)}
                    onExpand={onExpand}
                >
                    <Button size="small" onClick={busy ? stop : onClose}>
                        {busy ? "Dừng" : "Đóng"}
                    </Button>
                </MiniTask>
            )}
            <Dialog
                open={open}
                onClose={busy ? onMinimize : onClose}
                maxWidth="xs"
                fullWidth
            >
                <DialogTitle>Mở bằng trình phát ngoài</DialogTitle>
                <DialogContent>
                    {item && (
                        <Typography
                            variant="body2"
                            noWrap
                            sx={{ mb: 1, fontWeight: 500 }}
                        >
                            {item.name}
                        </Typography>
                    )}
                    {body}
                </DialogContent>
                <DialogActions>
                    {busy && <Button onClick={stop}>Dừng</Button>}
                    {busy ? (
                        <Button onClick={onMinimize}>Thu nhỏ</Button>
                    ) : (
                        <Button onClick={onClose}>Đóng</Button>
                    )}
                </DialogActions>
            </Dialog>
        </>
    );
}

ExternalPlayerDialog.propTypes = {
    item: PropTypes.object,
    open: PropTypes.bool,
    onExpand: PropTypes.func.isRequired,
    onMinimize: PropTypes.func.isRequired,
    onAttention: PropTypes.func.isRequired,
    onClose: PropTypes.func.isRequired,
};
