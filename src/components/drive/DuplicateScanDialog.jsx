import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    Button,
    Dialog,
    Checkbox,
    FormControlLabel,
    MenuItem,
    Paper,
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
import { getSnapshot, useDrive } from "../../services/drive";
import { scanLibraryDuplicates } from "../../services/duplicateScan";
import { chooseKeepers } from "../../services/duplicateClean";
import { readDeletePref, writeDeletePref } from "../../utils/deletePrefs";
import { pathTo } from "../../utils/tree";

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
    username,
    onTrashDuplicates,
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
    const [minimized, setMinimized] = useState(false);
    const [auto, setAuto] = useState(() =>
        readDeletePref(username, "duplicate-auto", false),
    );
    const autoRef = useRef(auto);
    const accountRef = useRef(username);
    accountRef.current = username;
    const trashRef = useRef(onTrashDuplicates);
    trashRef.current = onTrashDuplicates;
    const [confirmation, setConfirmation] = useState(null);
    const [summary, setSummary] = useState(null);
    const [cleanError, setCleanError] = useState(null);

    const clean = (value) => {
        if (
            !value ||
            value.scanUsername !== accountRef.current ||
            controller.current?.signal.aborted
        )
            return;
        const plan = chooseKeepers(value, getSnapshot().records);
        const text = `Đã chuyển ${
            plan.ids.length
        } file trùng vào thùng rác (giải phóng ${plan.bytes.toLocaleString()} byte)${
            plan.skipped ? `, bỏ qua ${plan.skipped} nhóm` : ""
        }`;
        if (!plan.ids.length) {
            setSummary({ text });
            return;
        }
        try {
            const undo = trashRef.current(plan.ids, text);
            const records = getSnapshot().records;
            const removed = new Set(plan.ids);
            setResult({
                ...value,
                groups: value.groups
                    .map((group) => ({
                        ...group,
                        items: group.items.filter(
                            ({ record }) => !removed.has(record.id),
                        ),
                    }))
                    .filter((group) => group.items.length > 1),
                isCurrent: () => getSnapshot().records === records,
            });
            setSummary({ text, undo });
            setCleanError(null);
        } catch (error) {
            setCleanError(error.message);
        }
    };

    const cleanRef = useRef(clean);
    cleanRef.current = clean;
    useEffect(() => {
        const preference = readDeletePref(username, "duplicate-auto", false);
        autoRef.current = preference;
        setAuto(preference);
        setConfirmation(null);
        setResult(null);
        setSummary(null);
        setCleanError(null);
    }, [username]);
    useEffect(() => {
        if (attempt === 0) return undefined;
        const abort = new AbortController();
        controller.current = abort;
        let mounted = true;
        setProgress(null);
        setResult(null);
        setFailure(null);
        setSummary(null);
        setCleanError(null);
        Promise.resolve()
            .then(() =>
                run({
                    signal: abort.signal,
                    folderId: scope === "folder" ? folderId : undefined,
                    recursive,
                    onProgress: (value) => mounted && setProgress(value),
                }),
            )
            .then((value) => {
                if (!mounted || accountRef.current !== username) return;
                const published = {
                    ...value,
                    status: abort.signal.aborted ? "cancelled" : value.status,
                    scanUsername: username,
                };
                setResult(published);
                if (
                    autoRef.current &&
                    published.status === "complete" &&
                    published.isCurrent()
                )
                    cleanRef.current(published);
            })
            .catch((error) => mounted && setFailure(error));
        return () => {
            mounted = false;
            abort.abort();
        };
    }, [attempt, run, folderId, scope, recursive, username]);
    const current =
        !result || (result.scanUsername === username && result.isCurrent());
    const groups = current ? result?.groups ?? [] : [];
    const running = attempt > 0 && !result && !failure;
    const byId = confirmation
        ? new Map(getSnapshot().records.map((record) => [record.id, record]))
        : null;
    const close = () => {
        controller.current?.abort();
        onClose();
    };
    if (minimized) {
        return (
            <Paper
                elevation={8}
                sx={{
                    position: "fixed",
                    left: 16,
                    bottom: 168,
                    width: 320,
                    maxWidth: {
                        xs: "calc(100vw - 104px)",
                        sm: "calc(100vw - 32px)",
                    },
                    p: 2,
                    zIndex: (theme) => theme.zIndex.snackbar,
                }}
            >
                <Typography variant="subtitle2">Quét file trùng</Typography>
                <Typography variant="body2" sx={{ my: 0.5 }}>
                    {cleanError
                        ? `Không thể chuyển vào thùng rác: ${cleanError}`
                        : summary
                        ? summary.text
                        : running
                        ? `Đã kiểm tra ${progress?.scanned ?? 0}/${
                              progress?.total ?? 0
                          }`
                        : failure
                        ? "Không thể quét thư viện."
                        : result && (!current || result.status === "stale")
                        ? "Kết quả đã được ẩn; hãy quét lại."
                        : result?.status === "complete"
                        ? `Quét xong: ${groups.length} nhóm trùng`
                        : result?.status === "cancelled"
                        ? "Đã dừng quét."
                        : result
                        ? "Quét đã dừng do lỗi."
                        : "Chưa bắt đầu quét."}
                </Typography>
                {running && (
                    <LinearProgress
                        variant={
                            progress?.total ? "determinate" : "indeterminate"
                        }
                        value={
                            progress?.total
                                ? (progress.scanned / progress.total) * 100
                                : 0
                        }
                    />
                )}
                <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
                    <Button
                        size="small"
                        variant="outlined"
                        onClick={() => setMinimized(false)}
                    >
                        Mở rộng
                    </Button>
                    {running && (
                        <Button
                            size="small"
                            color="error"
                            onClick={() => controller.current?.abort()}
                        >
                            Dừng quét
                        </Button>
                    )}
                    <Button size="small" onClick={close}>
                        Đóng
                    </Button>
                </Stack>
            </Paper>
        );
    }
    return (
        <Dialog open onClose={close} fullWidth maxWidth="sm">
            <DialogTitle>Tìm file trùng trong thư viện</DialogTitle>
            <DialogContent>
                <Stack spacing={2}>
                    {scheduleControls}
                    <FormControlLabel
                        control={
                            <Checkbox
                                checked={auto}
                                disabled={running}
                                onChange={(event) => {
                                    const checked = event.target.checked;
                                    autoRef.current = checked;
                                    setAuto(checked);
                                    writeDeletePref(
                                        username,
                                        "duplicate-auto",
                                        checked,
                                    );
                                }}
                            />
                        }
                        label="Tự chuyển bản trùng vào thùng rác khi quét xong"
                    />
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
                        qua thùng rác và file chưa tải xong. Chỉ so sánh các
                        file trong phạm vi đã chọn; hash đã lưu được dùng lại,
                        không tải lại file đó.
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
                    {summary && (
                        <Alert
                            severity="success"
                            action={
                                summary.undo && (
                                    <Button
                                        onClick={() => {
                                            summary.undo();
                                            setSummary(null);
                                        }}
                                    >
                                        Hoàn tác
                                    </Button>
                                )
                            }
                        >
                            {summary.text}
                        </Alert>
                    )}
                    {cleanError && <Alert severity="error">{cleanError}</Alert>}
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
                {result &&
                    current &&
                    result.status === "complete" &&
                    groups.length > 0 && (
                        <Button
                            onClick={() =>
                                setConfirmation(
                                    chooseKeepers(
                                        result,
                                        getSnapshot().records,
                                    ),
                                )
                            }
                        >
                            Dọn file trùng
                        </Button>
                    )}
                <Button variant="outlined" onClick={() => setMinimized(true)}>
                    Thu nhỏ
                </Button>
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
            <Dialog
                open={Boolean(confirmation && current)}
                onClose={() => setConfirmation(null)}
                fullWidth
                maxWidth="sm"
            >
                <DialogTitle>Chuyển file trùng vào thùng rác?</DialogTitle>
                <DialogContent dividers>
                    {confirmation && (
                        <>
                            <Typography>
                                {confirmation.groups.length} nhóm,{" "}
                                {confirmation.ids.length} file, giải phóng{" "}
                                {confirmation.bytes.toLocaleString()} byte
                                {confirmation.skipped
                                    ? `, bỏ qua ${confirmation.skipped} nhóm`
                                    : ""}
                                .
                            </Typography>
                            {confirmation.groups.map((group, index) => {
                                const describe = (record) =>
                                    `${
                                        pathTo(byId, record.parent)
                                            .map((folder) => folder.name)
                                            .join("/") || "/"
                                    } — ${record.name}`;
                                return (
                                    <Stack key={index} sx={{ mt: 1 }}>
                                        <Typography variant="subtitle2">
                                            Nhóm {index + 1}
                                        </Typography>
                                        {group.keep.map((record) => (
                                            <Typography
                                                key={record.id}
                                                variant="body2"
                                            >
                                                Giữ: {describe(record)}
                                            </Typography>
                                        ))}
                                        {group.targets.map((record) => (
                                            <Typography
                                                key={record.id}
                                                variant="body2"
                                            >
                                                Thùng rác: {describe(record)}
                                            </Typography>
                                        ))}
                                    </Stack>
                                );
                            })}
                        </>
                    )}
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setConfirmation(null)}>Huỷ</Button>
                    <Button
                        onClick={() => {
                            setConfirmation(null);
                            clean(result);
                        }}
                    >
                        Chuyển vào thùng rác
                    </Button>
                </DialogActions>
            </Dialog>
        </Dialog>
    );
}

DuplicateScanDialog.propTypes = {
    scheduleControls: PropTypes.node,
    username: PropTypes.string.isRequired,
    onTrashDuplicates: PropTypes.func.isRequired,
    folderId: PropTypes.string,
    folderName: PropTypes.string,
    onClose: PropTypes.func.isRequired,
    onOpen: PropTypes.func.isRequired,
    run: PropTypes.func,
};
