import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";

import {
    Box,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    Typography,
} from "@mui/material";

import { LOCAL_HELPER } from "../../config/features";
import { runCommand } from "../../services/archive/extractMessages";
import { splitWithHelper } from "../../services/splitHelper";
import { useHelperStatus } from "../../hooks/useHelperStatus";
import HelperStatus from "./HelperStatus";
import MiniTask from "./MiniTask";
import { formatSize } from "../../utils/format";
import {
    FREE_MAX,
    isVideoName,
    pieceBytes,
    pieceCount,
    splitCommand,
} from "../../utils/splitPlan";
import { probeVideo } from "../../utils/thumbnails";

const SHOWN = 5;

const INSTALL = {
    win32: "winget install Gyan.FFmpeg",
    darwin: "brew install ffmpeg",
};
const STAGE = {
    sending: "Đang gửi tệp cho chương trình hỗ trợ...",
    cutting: "Đang cắt video (giữ nguyên chất lượng)...",
};

/**
 * Cuts one video with the local helper and queues the pieces. The helper is
 * looked for when this opens; every other state says what to do next.
 */
function AutoCut({ item, limit, canSend, onSend, onReport }) {
    const { state, details, refresh } = useHelperStatus({
        need: "video",
        enabled: true,
    });
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [sent, setSent] = useState(0);
    const [lost, setLost] = useState(false);
    const [probeDone, setProbeDone] = useState(false);
    const wait = useRef({ live: true, timer: null, resolve: null });

    useEffect(() => {
        const current = wait.current;
        current.live = true;
        return () => {
            current.live = false;
            clearTimeout(current.timer);
            current.resolve?.();
        };
    }, []);

    useEffect(() => {
        if (lost && probeDone && state === "ready") setLost(false);
    }, [state, lost, probeDone]);

    useEffect(() => {
        onReport(item, { busy, error, sent });
    }, [item, busy, error, sent, onReport]);

    const cut = async () => {
        setError("");
        setBusy(STAGE.sending);
        try {
            const files = await splitWithHelper(
                item.file,
                limit,
                (stage, n, total) =>
                    setBusy(
                        stage === "fetching"
                            ? `Đang lấy phần ${n}/${total} từ chương trình hỗ trợ...`
                            : STAGE[stage],
                    ),
            );
            while (wait.current.live) {
                if (canSend() && onSend(item, files)) {
                    setSent(files.length);
                    break;
                }
                setBusy("Đã cắt xong, đang chờ lượt tải lên khác…");
                await new Promise((resolve) => {
                    wait.current.resolve = resolve;
                    wait.current.timer = setTimeout(resolve, 1000);
                });
                wait.current.resolve = null;
            }
        } catch (err) {
            if (!wait.current.live) return;
            if (err instanceof TypeError) {
                setProbeDone(false);
                setLost(true);
                refresh().then((state) => {
                    setProbeDone(true);
                    if (state === "ready") setLost(false);
                });
            }
            setError(err.message);
        }
        if (wait.current.live) setBusy("");
    };

    const text = { variant: "body2", color: "text.secondary" };
    let body;
    if (sent)
        body = (
            <Typography {...text}>
                Đã cắt thành {sent} phần và đưa vào hàng chờ tải lên.{" "}
                {item.removeOriginal && item.handle
                    ? "Khi tất cả các phần đã tải lên xong, tệp gốc sẽ được xoá khỏi máy như bạn đã chọn."
                    : "Tệp gốc vẫn còn nguyên trên máy."}
            </Typography>
        );
    else
        body = (
            <>
                <HelperStatus
                    state={lost ? "lost" : state}
                    need="video"
                    command={runCommand(window.location.origin)}
                    onRecheck={refresh}
                />
                {!lost && state === "no_extractor" && (
                    <Typography {...text}>
                        Cài bằng lệnh{" "}
                        <code>
                            {INSTALL[details?.platform] ??
                                "sudo apt install ffmpeg"}
                        </code>
                        , rồi bấm Kiểm tra lại.
                    </Typography>
                )}
                {!lost && state === "ready" ? (
                    <Typography {...text}>
                        ffmpeg đã sẵn sàng. Web sẽ cắt rồi tự tải các phần lên,
                        cần thêm chỗ trống trên ổ đĩa bằng khoảng 2 lần dung
                        lượng tệp.
                    </Typography>
                ) : (
                    <Typography {...text}>
                        {state === "checking" && !lost
                            ? "Đang kiểm tra helper…"
                            : "Cần chạy helper trước"}
                    </Typography>
                )}
                <Button
                    size="small"
                    variant="contained"
                    onClick={cut}
                    disabled={Boolean(busy) || lost || state !== "ready"}
                >
                    Tự cắt và tải lên
                </Button>
            </>
        );
    return (
        <Box sx={{ mt: 1 }}>
            {body}
            {busy && <Typography variant="body2">{busy}</Typography>}
            {!lost && error && (
                <Typography variant="body2" color="error">
                    {error}
                </Typography>
            )}
        </Box>
    );
}

function Row({ item, limit, canSend, onSend, onReport }) {
    const video = isVideoName(item.name);
    // undefined while the length is being read, null when it cannot be
    const [duration, setDuration] = useState(video ? undefined : null);
    const [copied, setCopied] = useState(false);
    const [again, setAgain] = useState(false);

    useEffect(() => {
        if (!video) return undefined;
        let live = true;
        probeVideo(item.file)
            .then((info) => info?.duration ?? null)
            .catch(() => null)
            .then((seconds) => live && setDuration(seconds));
        return () => {
            live = false;
        };
    }, [item.file, video]);

    const command = splitCommand(item.name, item.size, limit, duration);
    const ratio = Math.floor((pieceBytes(limit) / item.size) * 100) / 100;
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
        } catch {
            // no clipboard here: the command can still be selected by hand
        }
    };

    if (item.parts > 0 && !again)
        return (
            <Box sx={{ mb: 2 }}>
                <Typography variant="body2" sx={{ fontWeight: 500 }}>
                    {item.name} ({formatSize(item.size)})
                </Typography>
                <Typography variant="body2" color="text.secondary">
                    Thư mục này đã có {item.parts} phần của tệp này (
                    {item.name.replace(/\.[^.]+$/, "")}.part001...), không cần
                    cắt và tải lại.
                </Typography>
                <Button size="small" onClick={() => setAgain(true)}>
                    Vẫn muốn cắt lại
                </Button>
            </Box>
        );

    return (
        <Box sx={{ mb: 2 }}>
            <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {item.name} ({formatSize(item.size)})
            </Typography>
            {video && LOCAL_HELPER && (
                <AutoCut
                    item={item}
                    limit={limit}
                    canSend={canSend}
                    onSend={onSend}
                    onReport={onReport}
                />
            )}
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                {video && LOCAL_HELPER ? "Hoặc tự làm: " : ""}
                {video
                    ? `Cắt thành khoảng ${pieceCount(
                          item.size,
                          limit,
                      )} video, giữ nguyên chất lượng (không mã hoá lại). Cần cài sẵn ffmpeg. Mở cửa sổ lệnh (Terminal) tại thư mục chứa tệp, dán lệnh dưới đây, rồi tải các tệp .part001.mp4, .part002.mp4... lên.`
                    : `Không phải video, nên nén thành nhiều phần bằng 7-Zip (khoảng ${pieceCount(
                          item.size,
                          limit,
                      )} phần). Mở cửa sổ lệnh tại thư mục chứa tệp, dán lệnh dưới đây, rồi tải các tệp .7z.001, .7z.002... lên.`}
            </Typography>
            <Box
                component="pre"
                sx={{
                    m: 0,
                    mt: 1,
                    p: 1,
                    borderRadius: 1,
                    bgcolor: "action.hover",
                    fontSize: 12,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                }}
            >
                {command}
            </Box>
            {video && duration === null && (
                <Typography variant="caption" color="text.secondary">
                    Chưa đọc được thời lượng video. Thay &lt;số giây&gt; bằng
                    thời lượng video tính bằng giây nhân với {ratio}.
                </Typography>
            )}
            <Box>
                <Button
                    size="small"
                    onClick={copy}
                    disabled={video && duration === undefined}
                >
                    {copied ? "Đã chép" : "Chép lệnh"}
                </Button>
            </Box>
        </Box>
    );
}

/**
 * Files bigger than Telegram takes in one piece: they are not uploaded, and
 * this says how to cut them. See uploadEntries (driveActions.js).
 */
export default function OversizeDialog({
    files,
    limit,
    open,
    onExpand,
    onMinimize,
    onClose,
    onAttention,
    onBusy,
    canSend,
    onSend,
}) {
    const list = files ?? [];
    const [reports, setReports] = useState(new Map());
    const sendRef = useRef(onSend);
    sendRef.current = onSend;
    const attentionRef = useRef(onAttention);
    attentionRef.current = onAttention;
    const report = useRef((item, state) => {
        setReports((current) => {
            const next = new Map(current);
            next.set(item, state);
            return next;
        });
    }).current;
    const busyItems = [...reports].filter(([, state]) => state.busy);
    const busy = busyItems.length > 0;
    const failed = [...reports.values()].find((state) => state.error);
    const done = [...reports.values()].reduce(
        (sum, state) => sum + state.sent,
        0,
    );
    const stage = busyItems[0]?.[1].busy;
    const previousError = useRef("");
    useEffect(() => {
        onBusy(busy);
    }, [busy, onBusy]);
    useEffect(() => {
        if (failed?.error && previousError.current !== failed.error)
            attentionRef.current();
        previousError.current = failed?.error ?? "";
    }, [failed?.error]);
    return (
        <>
            {!open && (
                <MiniTask
                    title={
                        busyItems.length === 1
                            ? `Cắt video “${busyItems[0][0].name}”`
                            : busy
                            ? `Cắt ${busyItems.length} video`
                            : done
                            ? list.length === 1
                                ? `Cắt video “${list[0].name}”`
                                : `Cắt ${list.length} video`
                            : "Tệp quá lớn"
                    }
                    text={
                        failed?.error ||
                        stage ||
                        (done
                            ? `Đã cắt thành ${done} phần và đưa vào hàng chờ tải lên.`
                            : `${list.length} tệp chưa tải lên được.`)
                    }
                    progress={busy ? null : undefined}
                    error={Boolean(failed)}
                    onExpand={onExpand}
                >
                    {!busy && <Button onClick={onClose}>Đóng</Button>}
                </MiniTask>
            )}
            <Dialog
                open={open}
                keepMounted
                onClose={busy ? onMinimize : onClose}
                maxWidth="sm"
                fullWidth
            >
                <DialogTitle>
                    {list.length === 1
                        ? "Tệp này quá lớn để tải lên Telegram"
                        : `${list.length} tệp quá lớn để tải lên Telegram`}
                </DialogTitle>
                <DialogContent>
                    <Typography variant="body2" sx={{ mb: 2 }}>
                        Giới hạn của tài khoản này là {formatSize(limit ?? 0)}{" "}
                        mỗi tệp
                        {limit === FREE_MAX
                            ? " (chưa có Telegram Premium)"
                            : ""}
                        . Các tệp dưới đây chưa được tải lên; những tệp còn lại
                        vẫn tải bình thường.
                    </Typography>
                    {list.slice(0, SHOWN).map((item, i) => (
                        <Row
                            key={`${i}:${item.name}`}
                            item={item}
                            limit={limit}
                            canSend={canSend}
                            onSend={(...args) => sendRef.current(...args)}
                            onReport={report}
                        />
                    ))}
                    {list.length > SHOWN && (
                        <Typography variant="body2">
                            và {list.length - SHOWN} tệp khác, làm tương tự.
                        </Typography>
                    )}
                </DialogContent>
                <DialogActions>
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

Row.propTypes = {
    item: PropTypes.shape({
        name: PropTypes.string,
        size: PropTypes.number,
        file: PropTypes.object,
        parts: PropTypes.number,
    }),
    limit: PropTypes.number,
    canSend: PropTypes.func.isRequired,
    onSend: PropTypes.func,
    onReport: PropTypes.func,
};

AutoCut.propTypes = {
    item: PropTypes.object,
    limit: PropTypes.number,
    canSend: PropTypes.func.isRequired,
    onSend: PropTypes.func,
    onReport: PropTypes.func,
};

OversizeDialog.propTypes = {
    files: PropTypes.array,
    limit: PropTypes.number,
    onClose: PropTypes.func,
    onSend: PropTypes.func,
    open: PropTypes.bool,
    onExpand: PropTypes.func,
    onMinimize: PropTypes.func,
    onAttention: PropTypes.func,
    onBusy: PropTypes.func,
    canSend: PropTypes.func.isRequired,
};
