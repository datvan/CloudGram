import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    Button,
    Dialog,
    Checkbox,
    FormControlLabel,
    MenuItem,
    TextField,
    DialogActions,
    DialogContent,
    DialogTitle,
    LinearProgress,
    List,
    ListItemButton,
    ListItemText,
    Stack,
    Typography,
} from "@mui/material";
import { useDrive } from "../../services/drive";
import { scanLibraryDuplicates } from "../../services/duplicateScan";

const runManualScan = (options) =>
    navigator.locks.request(
        "cloudgram:duplicate-scan",
        { ifAvailable: true },
        (held) => {
            if (!held)
                throw new Error(
                    "Đang có lượt quét khác trong trình duyệt này.",
                );
            return scanLibraryDuplicates(options);
        },
    );

export default function DuplicateScanDialog({
    folderId = null,
    folderName = "Drive của tôi",
    scheduleControls,
    onClose,
    onOpen,
    run = runManualScan,
}) {
    useDrive();
    const [progress, setProgress] = useState(null);
    const [result, setResult] = useState(null);
    const [failure, setFailure] = useState(null);
    const controller = useRef(null);
    const [attempt, setAttempt] = useState(0);
    const [scope, setScope] = useState("folder");
    const [recursive, setRecursive] = useState(false);
    useEffect(() => {
        if (attempt === 0) return undefined;
        const abort = new AbortController();
        controller.current = abort;
        let mounted = true;
        setProgress(null);
        setResult(null);
        setFailure(null);
        Promise.resolve()
            .then(() =>
                run({
                    signal: abort.signal,
                    folderId: scope === "folder" ? folderId : undefined,
                    recursive,
                    onProgress: (value) => mounted && setProgress(value),
                }),
            )
            .then((value) => mounted && setResult(value))
            .catch((error) => mounted && setFailure(error));
        return () => {
            mounted = false;
            abort.abort();
        };
    }, [attempt, run, folderId, scope, recursive]);
    const current = !result || result.isCurrent();
    const groups = current ? result?.groups ?? [] : [];
    const running = attempt > 0 && !result && !failure;
    const close = () => {
        controller.current?.abort();
        onClose();
    };
    return (
        <Dialog open onClose={close} fullWidth maxWidth="sm">
            <DialogTitle>Tìm file trùng trong thư viện</DialogTitle>
            <DialogContent>
                <Stack spacing={2}>
                    {scheduleControls}
                    <TextField
                        select
                        label="Phạm vi kiểm tra"
                        value={scope}
                        disabled={running}
                        onChange={(event) => {
                            setScope(event.target.value);
                            setAttempt(0);
                            setResult(null);
                            setFailure(null);
                        }}
                    >
                        <MenuItem value="folder">
                            Thư mục hiện tại: {folderName}
                        </MenuItem>
                        <MenuItem value="library">Toàn thư viện</MenuItem>
                    </TextField>
                    {scope === "folder" && (
                        <FormControlLabel
                            control={
                                <Checkbox
                                    checked={recursive}
                                    disabled={running}
                                    onChange={(event) => {
                                        setRecursive(event.target.checked);
                                        setAttempt(0);
                                        setResult(null);
                                        setFailure(null);
                                    }}
                                />
                            }
                            label="Bao gồm thư mục con"
                        />
                    )}
                    <Typography variant="body2" color="text.secondary">
                        So sánh toàn bộ nội dung SHA-256 và kích thước, không
                        dựa vào tên. File cũ có thể cần tải về và giải mã. Bỏ
                        qua thùng rác và file chưa tải xong. Không tự động xoá
                        file. Chỉ so sánh các file trong phạm vi đã chọn; hash
                        đã lưu được dùng lại, không tải lại file đó.
                    </Typography>
                    {running && (
                        <>
                            <LinearProgress
                                variant={
                                    progress?.total
                                        ? "determinate"
                                        : "indeterminate"
                                }
                                value={
                                    progress?.total
                                        ? (progress.scanned / progress.total) *
                                          100
                                        : 0
                                }
                            />
                            <Typography variant="body2">
                                Đã kiểm tra {progress?.scanned ?? 0}/
                                {progress?.total ?? 0}
                                {progress?.current
                                    ? ` — ${progress.current.name}`
                                    : ""}
                            </Typography>
                        </>
                    )}
                    {failure && (
                        <Alert severity="error">
                            Không thể quét thư viện: {failure.message}
                        </Alert>
                    )}
                    {result && (!current || result.status === "stale") && (
                        <Alert severity="warning">
                            Thư viện hoặc tài khoản đã thay đổi. Kết quả đã được
                            ẩn; hãy quét lại.
                        </Alert>
                    )}
                    {result && current && result.status === "cancelled" && (
                        <Alert severity="info">
                            Đã dừng quét. Các nhóm dưới đây chỉ gồm file đã xác
                            minh trước khi dừng.
                        </Alert>
                    )}
                    {result && current && result.status === "error" && (
                        <Alert severity="error">
                            Quét đã dừng do lỗi. Kết quả không đầy đủ.
                        </Alert>
                    )}
                    {result && current && (
                        <Typography variant="body2">
                            Đã kiểm tra {result.scanned}/{result.total} file.
                            Chưa xác minh: {result.unscanned}.
                        </Typography>
                    )}
                    {result && current && result.skippedUnique > 0 && (
                        <Typography variant="body2">
                            Không cần tải {result.skippedUnique} file có kích
                            thước duy nhất.
                        </Typography>
                    )}
                    {result &&
                        current &&
                        result.status === "complete" &&
                        !groups.length && (
                            <Alert
                                severity={
                                    result.unscanned ? "warning" : "success"
                                }
                            >
                                {result.total === 0
                                    ? "Thư viện không có file đã tải xong để kiểm tra."
                                    : result.unscanned
                                    ? "Chưa tìm thấy file trùng trong các file đã xác minh. Một số file chưa kiểm tra được."
                                    : "Không tìm thấy file trùng nội dung."}
                            </Alert>
                        )}
                    {groups.map((group, index) => (
                        <Stack key={index} spacing={0.5}>
                            <Typography variant="subtitle2">
                                Nhóm {index + 1}: {group.items.length} file —{" "}
                                {group.size.toLocaleString()} byte/file
                            </Typography>
                            <List dense disablePadding>
                                {group.items.map(({ record, path }) => (
                                    <ListItemButton
                                        key={record.id}
                                        onClick={() => {
                                            if (result.isCurrent())
                                                onOpen(record);
                                            else
                                                setAttempt(
                                                    (value) => value + 1,
                                                );
                                        }}
                                    >
                                        <ListItemText
                                            primary={record.name}
                                            secondary={path}
                                        />
                                    </ListItemButton>
                                ))}
                            </List>
                        </Stack>
                    ))}
                    {result && current && result.errors.length > 0 && (
                        <Alert severity="warning">
                            Không xác minh được {result.errors.length} mục:
                            {result.errors.map(({ record, error }, index) => (
                                <Typography variant="body2" key={index}>
                                    {record?.name ?? "Thư viện"}:{" "}
                                    {error.message}
                                    {error.cleanupError
                                        ? `; dọn file tạm: ${error.cleanupError.message}`
                                        : ""}
                                </Typography>
                            ))}
                        </Alert>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions>
                {running ? (
                    <Button onClick={() => controller.current?.abort()}>
                        Dừng quét
                    </Button>
                ) : (
                    <Button onClick={() => setAttempt((value) => value + 1)}>
                        {attempt ? "Quét lại" : "Bắt đầu quét"}
                    </Button>
                )}
                <Button onClick={close}>Đóng</Button>
            </DialogActions>
        </Dialog>
    );
}

DuplicateScanDialog.propTypes = {
    scheduleControls: PropTypes.node,
    folderId: PropTypes.string,
    folderName: PropTypes.string,
    onClose: PropTypes.func.isRequired,
    onOpen: PropTypes.func.isRequired,
    run: PropTypes.func,
};
