import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    AlertTitle,
    Box,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    LinearProgress,
    Paper,
    Stack,
    TextField,
    Typography,
} from "@mui/material";
import { extractArchive } from "../../services/archive/extractArchive";
import { isCleanExtraction } from "../../services/archive/isCleanExtraction";
import {
    runCommand,
    messageFor,
    progressText,
    stageLabel,
    detailLine,
    GENERIC_MESSAGE,
} from "../../services/archive/extractMessages";
import { archiveKind } from "./fileTypes";
import { accountName } from "../../services/account";
import { readDeletePref, writeDeletePref } from "../../utils/deletePrefs";
import DuplicateDialog from "./DuplicateDialog";
import HelperStatus from "./HelperStatus";
import { useHelperStatus } from "../../hooks/useHelperStatus";

export default function ExtractDialog({
    item,
    onClose,
    onDone,
    run = extractArchive,
}) {
    const [password, setPassword] = useState("");
    const [needPassword, setNeedPassword] = useState(false);
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState(null);
    const [error, setError] = useState(null);
    const [copied, setCopied] = useState(false);
    const [result, setResult] = useState(null);
    const [duplicate, setDuplicate] = useState(null);
    const username = accountName();
    const kind = archiveKind(item);
    const needsHelper = kind === "rar" || kind === "7z";
    const { state: helperState, refresh } = useHelperStatus({
        need: "archive",
        format: needsHelper ? kind : undefined,
        enabled: needsHelper && !running && !result,
    });
    const [lost, setLost] = useState(false);
    const [probeDone, setProbeDone] = useState(false);
    useEffect(() => {
        if (lost && probeDone && helperState === "ready") setLost(false);
    }, [helperState, lost, probeDone]);
    useEffect(() => {
        if (lost && !running) {
            refresh().then((state) => {
                setProbeDone(true);
                if (state === "ready") setLost(false);
            });
        }
    }, [lost, running, refresh]);
    const [trashOriginal, setTrashOriginal] = useState(() =>
        readDeletePref(username, "extract"),
    );
    useEffect(() => {
        setTrashOriginal(readDeletePref(username, "extract"));
    }, [username]);
    // shrunk to a small corner card so the screen stays usable
    const [minimized, setMinimized] = useState(false);
    const controller = useRef(null);
    const finalizing = useRef(false);

    async function start(pw) {
        const abort = new AbortController();
        controller.current = abort;
        finalizing.current = false;
        setProgress(null);
        setRunning(true);
        setError(null);
        setCopied(false);
        setLost(false);
        setResult(null);
        let clean = false;
        try {
            const done = await run(item, {
                password: pw || undefined,
                trashOriginal,
                signal: abort.signal,
                onProgress: (next) => {
                    if (next.phase === "finalizing") finalizing.current = true;
                    setProgress(next);
                },
                onDuplicate: (found) =>
                    new Promise((resolve) => {
                        const finish = (answer) => {
                            abort.signal.removeEventListener("abort", onAbort);
                            setDuplicate(null);
                            resolve(answer);
                        };
                        const onAbort = () => finish({ action: "cancel" });
                        abort.signal.addEventListener("abort", onAbort, {
                            once: true,
                        });
                        setDuplicate({ ...found, finish });
                    }),
            });
            if (!abort.signal.aborted) {
                clean = isCleanExtraction(done, { trashOriginal });
                if (!clean) setResult(done);
            }
        } catch (e) {
            if (abort.signal.aborted || e?.name === "AbortError") return;
            if (e?.code === "zip_password") setNeedPassword(true);
            if (
                needsHelper &&
                ["helper_missing", "helper_outdated"].includes(e?.code)
            ) {
                setProbeDone(false);
                setLost(true);
            }
            setError(e);
        } finally {
            // Settle any duplicate prompt abandoned by a parallel upload failure.
            abort.abort();
            setDuplicate(null);
            if (controller.current === abort) controller.current = null;
            setRunning(false);
            finalizing.current = false;
        }
        if (clean) {
            onClose();
            onDone?.(item.name);
        }
    }

    useEffect(() => () => controller.current?.abort(), []);

    useEffect(() => {
        if (!copied) return undefined;
        const timer = setTimeout(() => setCopied(false), 2000);
        return () => clearTimeout(timer);
    }, [copied]);

    // a question, an error or the end result needs the user's eyes
    useEffect(() => {
        if (duplicate || error || result || !running) setMinimized(false);
    }, [duplicate, error, result, running]);

    function close() {
        if (running && finalizing.current) return;
        controller.current?.abort();
        onClose();
    }

    const fraction =
        progress?.phase === "helper-send"
            ? progress.total > 0
                ? (progress.sent / progress.total) * 100
                : null
            : progress?.phase === "helper-extract"
            ? progress.totalBytes > 0
                ? (progress.extractedBytes / progress.totalBytes) * 100
                : null
            : progress?.total > 0
            ? (progress.index / progress.total) * 100
            : null;
    const status = progressText(progress, { kind });
    const displayHelperState = lost ? "lost" : helperState;
    const helperReady = !needsHelper || (helperState === "ready" && !lost);
    const message = error && messageFor(error, { kind });
    const helperExplainsError =
        needsHelper &&
        (lost || ["helper_missing", "helper_outdated"].includes(error?.code));
    const detail =
        error &&
        detailLine({
            error,
            stage: error.stage,
            helperState: needsHelper ? displayHelperState : undefined,
        });

    return (
        <>
            <Dialog
                open={!minimized}
                onClose={running ? undefined : close}
                fullWidth
                maxWidth="xs"
            >
                <DialogTitle>Giải nén {item.name}</DialogTitle>
                <DialogContent>
                    {!running && !result && (
                        <Typography variant="body2" sx={{ mb: 1 }}>
                            Các file bên trong sẽ được giải nén và tải lên thành
                            một thư mục mới nằm cạnh{" "}
                            {kind === "zip" ? "file ZIP" : "file nén"} này.
                        </Typography>
                    )}
                    {needsHelper && !running && !result && (
                        <HelperStatus
                            state={displayHelperState}
                            need="archive"
                            command={runCommand(window.location.origin)}
                            onRecheck={refresh}
                        />
                    )}
                    {!running && !result && (
                        <FormControlLabel
                            control={
                                <Checkbox
                                    checked={trashOriginal}
                                    onChange={(e) => {
                                        setTrashOriginal(e.target.checked);
                                        writeDeletePref(
                                            username,
                                            "extract",
                                            e.target.checked,
                                        );
                                    }}
                                />
                            }
                            label="Chuyển file nén gốc vào thùng rác sau khi giải nén thành công"
                        />
                    )}
                    {needPassword && !running && !result && (
                        <TextField
                            autoFocus
                            fullWidth
                            type="password"
                            label={
                                kind === "zip"
                                    ? "Mật khẩu ZIP"
                                    : "Mật khẩu file nén"
                            }
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            onKeyDown={(e) => {
                                if (
                                    e.key === "Enter" &&
                                    password &&
                                    helperReady
                                )
                                    start(password);
                            }}
                            sx={{ mt: 1 }}
                        />
                    )}
                    {running && (
                        <>
                            <Typography variant="body2" sx={{ mb: 1 }}>
                                {status}
                            </Typography>
                            <LinearProgress
                                variant={
                                    fraction === null
                                        ? "indeterminate"
                                        : "determinate"
                                }
                                value={fraction ?? 0}
                            />
                            <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ display: "block", mt: 1 }}
                            >
                                Mỗi file được giải nén rồi tải lên ngay, tối đa
                                4 file tải lên cùng lúc; file trùng được bỏ qua
                                sẽ không tải lại. Bấm Thu nhỏ để tiếp tục dùng
                                trang.
                                {kind === "zip"
                                    ? trashOriginal
                                        ? " ZIP gốc chỉ vào thùng rác khi hoàn tất an toàn."
                                        : " File ZIP gốc được giữ nguyên."
                                    : trashOriginal
                                    ? " File nén gốc chỉ vào thùng rác khi hoàn tất an toàn."
                                    : " File nén gốc được giữ nguyên."}
                            </Typography>
                        </>
                    )}
                    {duplicate && (
                        <DuplicateDialog
                            items={[
                                {
                                    file: {
                                        name: duplicate.name,
                                        size: duplicate.size,
                                    },
                                    matches: duplicate.matches,
                                },
                            ]}
                            onResolve={([decision], applyAll) =>
                                duplicate.finish({ ...decision, applyAll })
                            }
                            onCancel={() => controller.current?.abort()}
                        />
                    )}
                    {error && (
                        <Alert severity="error" sx={{ mt: 1 }}>
                            {message === GENERIC_MESSAGE ? (
                                <>
                                    <AlertTitle>
                                        Giải nén không thành công
                                    </AlertTitle>
                                    <Typography variant="body2">
                                        Lỗi xảy ra ở bước{" "}
                                        <b>{stageLabel(error.stage)}</b>.
                                        {helperState === "ready" &&
                                        needsHelper &&
                                        !lost
                                            ? " Helper đang chạy bình thường."
                                            : ""}
                                        {
                                            ' Thử lại sau ít phút. Nếu vẫn lỗi, bấm "Sao chép chi tiết" và gửi cho người hỗ trợ.'
                                        }
                                    </Typography>
                                </>
                            ) : (
                                <>
                                    {!helperExplainsError && (
                                        <Typography variant="body2">
                                            {message}
                                        </Typography>
                                    )}
                                    <Typography variant="body2">
                                        Lỗi xảy ra ở bước{" "}
                                        <b>{stageLabel(error.stage)}</b>.
                                    </Typography>
                                </>
                            )}
                            <Box
                                component="code"
                                sx={{
                                    display: "block",
                                    fontFamily: "monospace",
                                    overflowWrap: "anywhere",
                                    p: 1,
                                    bgcolor: "action.hover",
                                }}
                            >
                                {detail}
                            </Box>
                            <Button
                                sx={{ minHeight: 44 }}
                                onClick={() => {
                                    navigator.clipboard
                                        ?.writeText(detail)
                                        .then(() => setCopied(true))
                                        .catch(() => {});
                                }}
                            >
                                {copied ? "Đã sao chép" : "Sao chép chi tiết"}
                            </Button>
                        </Alert>
                    )}
                    {result && (
                        <Alert
                            severity={
                                result.failed ||
                                result.cancelled ||
                                result.rejected ||
                                result.cleanupError ||
                                result.sourceTrashError
                                    ? "warning"
                                    : "success"
                            }
                            sx={{ mt: 1 }}
                        >
                            {result.cancelled
                                ? `Đã dừng. Đã tải lên ${result.stored} file.`
                                : `Đã tải lên ${result.stored} file.`}
                            {result.skippedDuplicates > 0 &&
                                ` Bỏ qua ${result.skippedDuplicates} file trùng.`}
                            {result.failed > 0 && ` ${result.failed} file lỗi.`}
                            {result.rejected > 0 &&
                                ` ${result.rejected} mục bị bỏ qua vì đường dẫn hoặc loại không an toàn.`}
                            {result.cleanupError &&
                                " Chưa dọn hết file tạm; sẽ thử lại khi mở lại."}
                            {result.sourceTrashed
                                ? kind === "zip"
                                    ? " Đã chuyển ZIP gốc vào thùng rác."
                                    : " Đã chuyển file nén gốc vào thùng rác."
                                : result.sourceTrashUncertain ||
                                  result.sourceTrashRollbackError
                                ? kind === "zip"
                                    ? " Chưa xác nhận được trạng thái ZIP gốc; hãy kiểm tra thùng rác khi đăng nhập lại."
                                    : " Chưa xác nhận được trạng thái file nén gốc; hãy kiểm tra thùng rác khi đăng nhập lại."
                                : kind === "zip"
                                ? " ZIP gốc được giữ lại."
                                : " File nén gốc được giữ lại."}
                            {result.sourceTrashError &&
                                (kind === "zip"
                                    ? " Không thể chuyển ZIP gốc vào thùng rác an toàn."
                                    : " Không thể chuyển file nén gốc vào thùng rác an toàn.")}
                        </Alert>
                    )}
                </DialogContent>
                <DialogActions
                    sx={{
                        px: 3,
                        pb: 2,
                        gap: 1,
                        flexWrap: "wrap",
                        "& .MuiButton-root": { minHeight: 44 },
                    }}
                >
                    {running ? (
                        <>
                            <Button
                                variant="outlined"
                                disabled={Boolean(duplicate)}
                                onClick={() => setMinimized(true)}
                            >
                                Thu nhỏ
                            </Button>
                            <Button
                                color="error"
                                variant="contained"
                                disabled={progress?.phase === "finalizing"}
                                onClick={close}
                            >
                                Dừng giải nén
                            </Button>
                        </>
                    ) : result ? (
                        <Button variant="contained" onClick={close}>
                            Đóng
                        </Button>
                    ) : (
                        <>
                            {needsHelper && !helperReady && (
                                <Typography variant="caption">
                                    {helperState === "checking" && !lost
                                        ? "Đang kiểm tra helper…"
                                        : "Cần chạy helper trước"}
                                </Typography>
                            )}
                            <Button color="inherit" onClick={close}>
                                Huỷ bỏ
                            </Button>
                            <Button
                                variant="contained"
                                disabled={
                                    (needPassword && !password) || !helperReady
                                }
                                onClick={() => start(password)}
                            >
                                Giải nén
                            </Button>
                        </>
                    )}
                </DialogActions>
            </Dialog>
            {minimized && running && (
                <Paper
                    elevation={8}
                    sx={{
                        position: "fixed",
                        left: 16,
                        bottom: 16,
                        width: 320,
                        maxWidth: "calc(100vw - 32px)",
                        p: 2,
                        zIndex: (theme) => theme.zIndex.snackbar,
                    }}
                >
                    <Typography variant="subtitle2" noWrap>
                        Giải nén {item.name}
                    </Typography>
                    <Typography variant="body2" noWrap sx={{ my: 0.5 }}>
                        {status}
                    </Typography>
                    <LinearProgress
                        variant={
                            fraction === null ? "indeterminate" : "determinate"
                        }
                        value={fraction ?? 0}
                    />
                    <Stack
                        direction="row"
                        spacing={1}
                        sx={{ mt: 1.5, "& .MuiButton-root": { minHeight: 44 } }}
                    >
                        <Button
                            size="small"
                            variant="outlined"
                            onClick={() => setMinimized(false)}
                        >
                            Mở rộng
                        </Button>
                        <Button
                            size="small"
                            color="error"
                            variant="contained"
                            disabled={progress?.phase === "finalizing"}
                            onClick={close}
                        >
                            Dừng
                        </Button>
                    </Stack>
                </Paper>
            )}
        </>
    );
}

ExtractDialog.propTypes = {
    item: PropTypes.shape({ name: PropTypes.string.isRequired }).isRequired,
    onClose: PropTypes.func.isRequired,
    onDone: PropTypes.func,
    run: PropTypes.func,
};
