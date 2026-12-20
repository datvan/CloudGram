import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    AlertTitle,
    Button,
    LinearProgress,
    Paper,
    Stack,
    Typography,
} from "@mui/material";
import { useHelperStatus } from "../../hooks/useHelperStatus";
import { runCommand } from "../../services/archive/extractMessages";
import { convertWithHelper } from "../../services/convertHelper";
import {
    convertDetail,
    convertMessage,
    convertStageLabel,
} from "../../services/convertMessages";
import { createRangeReader } from "../../services/convertSource";
import { formatSize } from "../../utils/format";
import HelperStatus from "./HelperStatus";

export default function HelperConvertPreview({
    item,
    renderPlayer,
    onDownload,
}) {
    const { state, refresh } = useHelperStatus({
        need: "convert",
        enabled: true,
    });
    const [phase, setPhase] = useState("idle");
    const [progress, setProgress] = useState({
        stage: "uploading",
        percent: 0,
    });
    const [failure, setFailure] = useState(null);
    const [playUrl, setPlayUrl] = useState("");
    const [copied, setCopied] = useState(false);
    const [lost, setLost] = useState(false);
    const [probeDone, setProbeDone] = useState(false);
    const lifecycle = useRef(null);

    useEffect(() => {
        const current = { cancelled: false, controller: null, result: null };
        lifecycle.current = current;
        setPhase("idle");
        setFailure(null);
        setPlayUrl("");
        setCopied(false);
        setLost(false);
        setProbeDone(false);
        return () => {
            current.cancelled = true;
            current.controller?.abort();
            if (current.result) current.result.close().catch(() => {});
        };
    }, [item.id]);

    useEffect(() => {
        if (lost && probeDone && state === "ready") setLost(false);
    }, [state, lost, probeDone]);

    async function start() {
        const current = lifecycle.current;
        if (!current || current.controller) return;
        const controller = new AbortController();
        current.controller = controller;
        setFailure(null);
        setCopied(false);
        setProgress({ stage: "uploading", percent: 0 });
        setPhase("working");
        const readRange = createRangeReader(item);
        const read = async (start, end) => {
            try {
                return await readRange(start, end);
            } catch {
                throw Object.assign(new Error(), {
                    code: "stream_unavailable",
                    stage: "upload",
                });
            }
        };
        const dot = item.name.lastIndexOf(".");
        try {
            const result = await convertWithHelper({
                read,
                size: item.size,
                name: item.name,
                ext: dot < 0 ? "" : item.name.slice(dot + 1).toLowerCase(),
                onProgress: (next) => {
                    if (!current.cancelled && !controller.signal.aborted)
                        setProgress(next);
                },
                signal: controller.signal,
            });
            if (current.cancelled || controller.signal.aborted) {
                result.close().catch(() => {});
                return;
            }
            current.result = result;
            setPlayUrl(result.playUrl);
            setPhase("playing");
        } catch (error) {
            if (current.cancelled || controller.signal.aborted) return;
            const helperState =
                error?.code === "helper_missing" ? "lost" : state;
            setFailure({
                code: error?.code,
                stage: error?.stage,
                detail: convertDetail({
                    error,
                    stage: error?.stage,
                    helperState,
                }),
            });
            setPhase("error");
            if (error?.code === "helper_missing") {
                setProbeDone(false);
                setLost(true);
                refresh().then((next) => {
                    if (current.cancelled) return;
                    setProbeDone(true);
                    if (next === "ready") setLost(false);
                });
            }
        } finally {
            if (current.controller === controller) current.controller = null;
        }
    }

    function cancel() {
        const current = lifecycle.current;
        current?.controller?.abort();
        if (current) current.controller = null;
        setPhase("idle");
    }

    const ready = state === "ready" && !lost;
    const percent = Math.round(progress.percent);
    return (
        <Paper sx={{ maxWidth: 560, mx: "auto", p: 2 }}>
            <Stack spacing={2}>
                {phase === "playing" ? (
                    renderPlayer(playUrl)
                ) : (
                    <>
                        <Typography>
                            Video này lớn ({formatSize(item.size)}) nên trình
                            duyệt không mở thẳng được. Helper sẽ chuyển sang MP4
                            trên máy bạn rồi phát. Máy sẽ chạy khá nặng vài
                            phút.
                        </Typography>
                        <HelperStatus
                            state={lost ? "lost" : state}
                            need="convert"
                            command={runCommand(window.location.origin)}
                            onRecheck={refresh}
                        />
                        {phase === "working" ? (
                            <>
                                <Typography>
                                    {progress.stage === "uploading"
                                        ? "Đang gửi tệp sang helper…"
                                        : "Đang chuyển đổi…"}{" "}
                                    {percent}%
                                </Typography>
                                <LinearProgress
                                    variant="determinate"
                                    value={percent}
                                />
                                <Button onClick={cancel}>Huỷ</Button>
                            </>
                        ) : (
                            <>
                                {phase === "error" && failure && (
                                    <Alert severity="error">
                                        <AlertTitle>
                                            {convertMessage(failure.code)}
                                        </AlertTitle>
                                        <Typography variant="body2">
                                            Lỗi xảy ra ở bước{" "}
                                            {convertStageLabel(failure.stage)}
                                        </Typography>
                                        <Typography variant="body2">
                                            {failure.detail}
                                        </Typography>
                                        <Button
                                            onClick={() => {
                                                navigator.clipboard
                                                    ?.writeText(failure.detail)
                                                    .then(() => setCopied(true))
                                                    .catch(() => {});
                                            }}
                                        >
                                            {copied
                                                ? "Đã sao chép"
                                                : "Sao chép chi tiết"}
                                        </Button>
                                    </Alert>
                                )}
                                {!ready && (
                                    <Typography variant="caption">
                                        {state === "checking" && !lost
                                            ? "Đang kiểm tra helper…"
                                            : "Cần chạy helper trước"}
                                    </Typography>
                                )}
                                <Stack direction="row" spacing={1}>
                                    <Button
                                        variant="contained"
                                        disabled={!ready}
                                        onClick={start}
                                    >
                                        {phase === "error"
                                            ? "Thử lại"
                                            : "Chuyển và xem"}
                                    </Button>
                                    <Button onClick={onDownload}>
                                        Tải xuống
                                    </Button>
                                </Stack>
                            </>
                        )}
                    </>
                )}
            </Stack>
        </Paper>
    );
}

HelperConvertPreview.propTypes = {
    item: PropTypes.shape({
        id: PropTypes.any.isRequired,
        name: PropTypes.string.isRequired,
        size: PropTypes.number.isRequired,
    }).isRequired,
    renderPlayer: PropTypes.func.isRequired,
    onDownload: PropTypes.func.isRequired,
};
