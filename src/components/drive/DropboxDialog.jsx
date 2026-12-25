import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";

import {
    Alert,
    Box,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    IconButton,
    LinearProgress,
    Stack,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import CloseIcon from "@mui/icons-material/Close";

import {
    cancelImport,
    clearFinished,
    isDropboxLink,
    startImport,
    startUpdate,
    useImports,
} from "../../services/dropboxImport";
import { formatSize } from "../../utils/format";
import MiniTask from "./MiniTask";

// the same preference as UploadModeDialog, so both remember one choice
const COMPRESS_KEY = "cloudgram.compressMedia";

function loadCompress() {
    try {
        return localStorage.getItem(COMPRESS_KEY) !== "0";
    } catch {
        return true;
    }
}

function jobStatus(job) {
    const status = {
        waiting: "Đang chờ…",
        working: job.total
            ? `Đang tải ${formatSize(job.received)} / ${formatSize(job.total)}`
            : `Đang tải ${formatSize(job.received)}`,
        done: "Đã tải xong từ Dropbox",
        error: job.error,
        cancelled: "Đã dừng",
    }[job.status];
    const skipped = job.skipped.length;
    const updating = job.mode === "update";
    const planned = job.found > 0 || job.kept > 0 || job.changed?.length > 0;
    const updateStatus =
        job.status === "done" && job.found === 0
            ? `Không có tệp mới · bỏ qua ${job.kept} tệp cũ`
            : `${job.found} tệp mới · bỏ qua ${job.kept} tệp cũ`;
    const text = updating
        ? job.status === "error" || job.status === "cancelled"
            ? status
            : !planned && job.status !== "done"
            ? "Đang so sánh với Dropbox…"
            : `${updateStatus}${job.status === "working" ? ` · ${status}` : ""}`
        : status;
    return `${text}${
        job.files > 0 ? ` · ${job.files} tệp đã vào hàng đợi tải lên` : ""
    }${!updating && skipped > 0 ? ` · bỏ qua ${skipped} tệp` : ""}`;
}

function JobRow({ job }) {
    const fraction = job.total ? job.received / job.total : null;
    const skipped = job.skipped.length;
    const updating = job.mode === "update";
    return (
        <Box sx={{ py: 1 }}>
            <Stack direction="row" alignItems="center" spacing={1}>
                <Typography
                    variant="body2"
                    sx={{ flex: 1, fontWeight: 500, wordBreak: "break-all" }}
                >
                    {job.name || job.link}
                </Typography>
                {(job.status === "waiting" || job.status === "working") && (
                    <Button
                        size="small"
                        color="inherit"
                        onClick={() => cancelImport(job.id)}
                    >
                        Dừng
                    </Button>
                )}
            </Stack>
            {job.status === "working" && (
                <LinearProgress
                    variant={
                        fraction === null ? "indeterminate" : "determinate"
                    }
                    value={(fraction ?? 0) * 100}
                    sx={{ my: 0.5 }}
                />
            )}
            <Typography
                variant="caption"
                color={job.status === "error" ? "error" : "text.secondary"}
                component="div"
            >
                {jobStatus(job)}
            </Typography>
            {updating && job.changed?.length > 0 && (
                <Typography
                    variant="caption"
                    color="text.secondary"
                    component="div"
                    sx={{ wordBreak: "break-all" }}
                >
                    {job.changed.length} tệp đã thay đổi trên Dropbox, giữ bản
                    cũ: {job.changed.slice(0, 5).join(", ")}
                    {job.changed.length > 5 &&
                        `, và ${job.changed.length - 5} tệp khác`}
                </Typography>
            )}
            {skipped > 0 && (
                <Typography
                    variant="caption"
                    color="text.secondary"
                    component="div"
                    sx={{ wordBreak: "break-all" }}
                >
                    {job.skipped
                        .slice(0, 5)
                        .map((s) => `${s.name} (${s.reason})`)
                        .join(", ")}
                    {skipped > 5 && `, và ${skipped - 5} tệp khác`}
                </Typography>
            )}
        </Box>
    );
}

JobRow.propTypes = { job: PropTypes.object.isRequired };

/**
 * Paste one or more Dropbox shared links (a file or a whole folder) and copy
 * them into the current folder, keeping Dropbox's folder structure.
 */
export default function DropboxDialog({
    open,
    targetName,
    target,
    update,
    opened,
    onClose,
    onExpand,
    onMinimize,
    onAttention,
}) {
    const jobs = useImports();
    const [links, setLinks] = useState([""]);
    const [compress, setCompress] = useState(loadCompress);
    const [touched, setTouched] = useState(false);
    const [updateSubmitted, setUpdateSubmitted] = useState(false);
    const submittedUpdate = useRef(null);
    const seen = useRef(new Set());
    const alerted = useRef(new Set());
    const attention = useRef(onAttention);
    attention.current = onAttention;
    const [, setSeenVersion] = useState(0);
    const active = jobs.filter(
        (job) => job.status === "waiting" || job.status === "working",
    );
    const unseen = jobs.filter(
        (job) =>
            job.status !== "waiting" &&
            job.status !== "working" &&
            !seen.current.has(job.id),
    );
    const visible = jobs.filter(
        (job) => active.includes(job) || unseen.includes(job),
    );
    const newest = visible[visible.length - 1];
    const working = active.find((job) => job.status === "working");
    const cardJob = working || unseen[unseen.length - 1] || active[0];
    const comparing =
        working?.mode === "update" &&
        !working.found &&
        !working.kept &&
        !working.changed?.length;

    useEffect(() => {
        setLinks([""]);
        setTouched(false);
        setUpdateSubmitted(false);
        submittedUpdate.current = null;
        setCompress(loadCompress());
    }, [opened]);

    useEffect(() => {
        for (const job of jobs) {
            if (job.status === "error" && !alerted.current.has(job.id)) {
                alerted.current.add(job.id);
                if (!open) attention.current(job);
            }
            if (open && job.status !== "waiting" && job.status !== "working")
                seen.current.add(job.id);
        }
    }, [jobs, open]);

    const filled = links.map((l) => l.trim()).filter(Boolean);
    const invalid = links.map((l) => l.trim() !== "" && !isDropboxLink(l));
    const canStart = filled.length > 0 && !invalid.some(Boolean);
    const folderLinkValid =
        isDropboxLink(links[0]) &&
        /^https:\/\/(www\.)?dropbox\.com\/(scl\/fo|sh)\//.test(links[0].trim());
    let latestUpdate;
    if (update) {
        for (let i = jobs.length - 1; i >= 0; i--) {
            if (jobs[i].mode === "update" && jobs[i].parentID === update.id) {
                latestUpdate = jobs[i];
                break;
            }
        }
    }
    const retryUpdate = latestUpdate?.status === "error";
    const updateActive =
        latestUpdate?.status === "waiting" ||
        latestUpdate?.status === "working";
    const askUpdateLink =
        update &&
        !updateActive &&
        (retryUpdate || (update.needsLink && !updateSubmitted));
    const storedLinkRetry =
        retryUpdate && !update?.needsLink && !links[0].trim();
    const validUpdateLink = folderLinkValid || storedLinkRetry;

    function setLink(index, value) {
        // several links pasted at once fill several boxes; a one-line input
        // drops the line breaks, so a new "https://" also starts a link
        const parts = value.split(/\s+|(?=https?:\/\/)/).filter(Boolean);
        setLinks((current) => {
            const next = [...current];
            if (parts.length > 1) next.splice(index, 1, ...parts);
            else next[index] = value;
            return next;
        });
    }

    function start() {
        setTouched(true);
        if (update ? !askUpdateLink || !validUpdateLink : !canStart) return;
        const submissionKey = update
            ? `${update.id}:${latestUpdate?.id ?? ""}`
            : null;
        if (update && submittedUpdate.current === submissionKey) return;
        if (update) submittedUpdate.current = submissionKey;
        try {
            localStorage.setItem(COMPRESS_KEY, compress ? "1" : "0");
        } catch {
            // private mode; the choice just is not remembered
        }
        if (update) {
            if (storedLinkRetry) startUpdate(update.id);
            else startUpdate(update.id, links[0].trim(), { asMedia: compress });
            setUpdateSubmitted(true);
        } else {
            startImport(filled, target, { asMedia: compress });
        }
        setLinks([""]);
        setTouched(false);
        onMinimize();
    }

    const finished = jobs.some(
        (j) => j.status !== "waiting" && j.status !== "working",
    );
    function close() {
        setLinks([""]);
        setTouched(false);
        setUpdateSubmitted(false);
        submittedUpdate.current = null;
        setCompress(loadCompress());
        onClose();
    }

    return (
        <>
            {!open && cardJob && (
                <MiniTask
                    title={
                        visible.length > 1
                            ? `Dropbox: ${visible.length} việc`
                            : `${
                                  cardJob.mode === "update"
                                      ? "Cập nhật"
                                      : "Nhập"
                              } “${cardJob.name || cardJob.link}”`
                    }
                    text={jobStatus(cardJob)}
                    progress={
                        working
                            ? comparing || !working.total
                                ? null
                                : Math.min(
                                      100,
                                      (working.received / working.total) * 100,
                                  )
                            : undefined
                    }
                    error={cardJob.status === "error"}
                    onExpand={() => onExpand(newest)}
                >
                    {active.length === 1 && (
                        <Button onClick={() => cancelImport(active[0].id)}>
                            Dừng
                        </Button>
                    )}
                    {!active.length && (
                        <Button
                            onClick={() => {
                                for (const job of unseen)
                                    seen.current.add(job.id);
                                setSeenVersion((value) => value + 1);
                                close();
                            }}
                        >
                            Đóng
                        </Button>
                    )}
                </MiniTask>
            )}
            <Dialog
                open={open}
                onClose={active.length ? onMinimize : close}
                maxWidth="sm"
                fullWidth
            >
                <DialogTitle>
                    {update
                        ? `Cập nhật “${update.name}” từ Dropbox`
                        : "Nhập từ Dropbox"}
                </DialogTitle>
                <DialogContent>
                    {update ? (
                        askUpdateLink && (
                            <>
                                <Typography
                                    variant="body2"
                                    color="text.secondary"
                                    sx={{ mb: 2 }}
                                >
                                    {retryUpdate
                                        ? "Có thể thử lại, hoặc dán link Dropbox khác cho thư mục này."
                                        : "Thư mục này chưa lưu link. Dán link Dropbox một lần, từ lần sau chỉ cần một click."}
                                </Typography>
                                <TextField
                                    fullWidth
                                    size="small"
                                    autoFocus
                                    label="Link thư mục Dropbox"
                                    placeholder="https://www.dropbox.com/scl/fo/…"
                                    value={links[0]}
                                    onChange={(e) => setLinks([e.target.value])}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                            e.preventDefault();
                                            start();
                                        }
                                    }}
                                    error={touched && !validUpdateLink}
                                    helperText={
                                        touched && !validUpdateLink
                                            ? "Hãy nhập link chia sẻ thư mục Dropbox."
                                            : undefined
                                    }
                                />
                                <FormControlLabel
                                    sx={{ display: "flex", mt: 1 }}
                                    control={
                                        <Checkbox
                                            checked={compress}
                                            onChange={(e) =>
                                                setCompress(e.target.checked)
                                            }
                                        />
                                    }
                                    label="Nén ảnh và video (gửi dạng media như Telegram)"
                                />
                            </>
                        )
                    ) : (
                        <>
                            <Typography
                                variant="body2"
                                color="text.secondary"
                                sx={{ mb: 2 }}
                            >
                                Dán link chia sẻ Dropbox của một tệp hoặc cả thư
                                mục. Thư mục được tạo lại đúng cấu trúc trong{" "}
                                {targetName}. Tệp đi thẳng từ Dropbox qua trình
                                duyệt này lên Telegram, nên cần giữ tab mở đến
                                khi xong.
                            </Typography>
                            <Stack spacing={1}>
                                {links.map((link, index) => (
                                    <Stack
                                        key={index}
                                        direction="row"
                                        spacing={1}
                                        alignItems="flex-start"
                                    >
                                        <TextField
                                            fullWidth
                                            size="small"
                                            autoFocus={
                                                index === links.length - 1
                                            }
                                            placeholder="https://www.dropbox.com/scl/fo/…"
                                            value={link}
                                            onChange={(e) =>
                                                setLink(index, e.target.value)
                                            }
                                            onPaste={(e) => {
                                                const text =
                                                    e.clipboardData.getData(
                                                        "text",
                                                    );
                                                if (!/\s/.test(text.trim()))
                                                    return;
                                                e.preventDefault();
                                                setLink(index, link + text);
                                            }}
                                            onKeyDown={(e) => {
                                                if (e.key === "Enter") {
                                                    e.preventDefault();
                                                    start();
                                                }
                                            }}
                                            error={
                                                invalid[index] &&
                                                (touched || link.length > 20)
                                            }
                                            helperText={
                                                invalid[index] &&
                                                (touched || link.length > 20)
                                                    ? "Không phải link chia sẻ Dropbox."
                                                    : undefined
                                            }
                                        />
                                        <Tooltip title="Bỏ link này">
                                            <span>
                                                <IconButton
                                                    onClick={() =>
                                                        setLinks((current) =>
                                                            current.length > 1
                                                                ? current.filter(
                                                                      (_, i) =>
                                                                          i !==
                                                                          index,
                                                                  )
                                                                : [""],
                                                        )
                                                    }
                                                    disabled={
                                                        links.length === 1 &&
                                                        !link
                                                    }
                                                >
                                                    <CloseIcon fontSize="small" />
                                                </IconButton>
                                            </span>
                                        </Tooltip>
                                    </Stack>
                                ))}
                            </Stack>
                            <Button
                                startIcon={<AddIcon />}
                                onClick={() =>
                                    setLinks((current) => [...current, ""])
                                }
                                sx={{ mt: 1 }}
                            >
                                Thêm link
                            </Button>
                            <FormControlLabel
                                sx={{ display: "flex", mt: 1 }}
                                control={
                                    <Checkbox
                                        checked={compress}
                                        onChange={(e) =>
                                            setCompress(e.target.checked)
                                        }
                                    />
                                }
                                label="Nén ảnh và video (gửi dạng media như Telegram)"
                            />
                            <Typography
                                variant="caption"
                                color="text.secondary"
                            >
                                {compress
                                    ? "Ảnh dưới 10 MB và video MP4 được Telegram nén; tệp khác giữ nguyên."
                                    : "Mọi tệp giữ nguyên bản gốc từng byte."}{" "}
                                Tệp đã có cùng tên và dung lượng trong thư mục
                                sẽ được bỏ qua, nên chạy lại một link bị ngắt
                                giữa chừng không tạo bản trùng.
                            </Typography>
                        </>
                    )}
                    {jobs.length > 0 && (
                        <Box sx={{ mt: 2 }}>
                            <Typography variant="subtitle2">
                                Tiến trình
                            </Typography>
                            {jobs.map((job) => (
                                <JobRow key={job.id} job={job} />
                            ))}
                            {jobs.some((j) => j.status === "error") && (
                                <Alert severity="info" sx={{ mt: 1 }}>
                                    Link lỗi có thể chạy lại: tệp đã tải lên sẽ
                                    được bỏ qua.
                                </Alert>
                            )}
                        </Box>
                    )}
                </DialogContent>
                <DialogActions>
                    {finished && (
                        <Button onClick={clearFinished} sx={{ mr: "auto" }}>
                            Xoá mục đã xong
                        </Button>
                    )}
                    <Button onClick={active.length ? onMinimize : close}>
                        {active.length ? "Thu nhỏ" : "Đóng"}
                    </Button>
                    {(!update || askUpdateLink) && (
                        <Button
                            variant="contained"
                            onClick={start}
                            disabled={
                                update
                                    ? !filled.length && !storedLinkRetry
                                    : !filled.length
                            }
                        >
                            {update ? "Cập nhật" : "Bắt đầu"}
                        </Button>
                    )}
                </DialogActions>
            </Dialog>
        </>
    );
}

DropboxDialog.propTypes = {
    open: PropTypes.bool,
    target: PropTypes.string,
    targetName: PropTypes.string,
    opened: PropTypes.number,
    update: PropTypes.shape({
        id: PropTypes.string.isRequired,
        name: PropTypes.string.isRequired,
        needsLink: PropTypes.bool.isRequired,
    }),
    onClose: PropTypes.func,
    onExpand: PropTypes.func,
    onMinimize: PropTypes.func,
    onAttention: PropTypes.func,
};
