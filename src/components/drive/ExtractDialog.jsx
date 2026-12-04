import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    LinearProgress,
    TextField,
    Typography,
} from "@mui/material";
import { extractArchive } from "../../services/archive/extractArchive";
import DuplicateDialog from "./DuplicateDialog";

const ERRORS = {
    zip_password: "Sai mật khẩu hoặc file ZIP cần mật khẩu.",
    zip_crc: "File ZIP bị hỏng (sai mã kiểm tra).",
    zip_invalid: "Không đọc được file ZIP này.",
    zip_entries_limit: "File ZIP có quá nhiều mục để giải nén an toàn.",
    zip_deadline: "Giải nén quá lâu nên đã dừng.",
    archive_empty: "Không có mục nào giải nén được an toàn.",
    archive_scope_changed: "Tài khoản đã thay đổi nên đã dừng giải nén.",
    archive_staging_no_space: "Không đủ dung lượng trống trên máy để giải nén.",
    archive_staging_unsupported:
        "Trình duyệt này chưa hỗ trợ vùng lưu tạm để giải nén.",
};

function message(error) {
    return (
        ERRORS[error?.code] ??
        ERRORS[error?.message] ??
        "Giải nén không thành công."
    );
}

export default function ExtractDialog({ item, onClose, run = extractArchive }) {
    const [password, setPassword] = useState("");
    const [needPassword, setNeedPassword] = useState(false);
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState(null);
    const [error, setError] = useState(null);
    const [result, setResult] = useState(null);
    const [duplicate, setDuplicate] = useState(null);
    const controller = useRef(null);
    const started = useRef(false);

    async function start(pw) {
        const abort = new AbortController();
        controller.current = abort;
        setRunning(true);
        setError(null);
        setResult(null);
        try {
            const done = await run(item, {
                password: pw || undefined,
                signal: abort.signal,
                onProgress: setProgress,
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
            if (!abort.signal.aborted) setResult(done);
        } catch (e) {
            if (abort.signal.aborted || e?.name === "AbortError") return;
            if (e?.code === "zip_password") setNeedPassword(true);
            setError(message(e));
        } finally {
            if (controller.current === abort) controller.current = null;
            setRunning(false);
        }
    }

    useEffect(() => {
        if (started.current) return undefined;
        started.current = true;
        start();
        return undefined;
        // runs once on open; start only reads props and state setters
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => () => controller.current?.abort(), []);

    function close() {
        controller.current?.abort();
        onClose();
    }

    const fraction =
        progress?.total > 0 ? (progress.index / progress.total) * 100 : null;

    return (
        <Dialog
            open
            onClose={running ? undefined : close}
            fullWidth
            maxWidth="xs"
        >
            <DialogTitle>Giải nén {item.name}</DialogTitle>
            <DialogContent>
                {needPassword && !running && !result && (
                    <TextField
                        autoFocus
                        fullWidth
                        type="password"
                        label="Mật khẩu ZIP"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter" && password) start(password);
                        }}
                        sx={{ mt: 1 }}
                    />
                )}
                {running && (
                    <>
                        <Typography variant="body2" sx={{ mb: 1 }}>
                            {progress?.phase === "extract" ||
                            progress?.phase === "stored"
                                ? `Đang giải nén và tải lên ${Math.min(
                                      (progress.index ?? 0) + 1,
                                      progress.total,
                                  )}/${progress.total}${
                                      progress.name ? `: ${progress.name}` : ""
                                  }`
                                : "Đang đọc file ZIP…"}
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
                            File ZIP gốc được giữ nguyên. Mỗi file được tải lên
                            xong mới giải nén file kế tiếp.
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
                        {error}
                    </Alert>
                )}
                {result && (
                    <Alert
                        severity={
                            result.failed || result.cancelled || result.rejected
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
                    </Alert>
                )}
            </DialogContent>
            <DialogActions>
                {needPassword && !running && !result ? (
                    <Button
                        disabled={!password}
                        onClick={() => start(password)}
                    >
                        Giải nén
                    </Button>
                ) : null}
                <Button onClick={close}>
                    {running ? "Dừng" : result ? "Đóng" : "Huỷ"}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

ExtractDialog.propTypes = {
    item: PropTypes.shape({ name: PropTypes.string.isRequired }).isRequired,
    onClose: PropTypes.func.isRequired,
    run: PropTypes.func,
};
