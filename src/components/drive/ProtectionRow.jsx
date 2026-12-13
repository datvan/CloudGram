import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import PropTypes from "prop-types";
import {
    Box,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    Radio,
    RadioGroup,
    Stack,
    Typography,
} from "@mui/material";
import { PARITY, SLICE_INTEGRITY } from "../../config/features";
import { getRecord } from "../../services/drive";
import { encryptedSize } from "../../services/fileCrypto";
import {
    createParityRuntime,
    parityLevelOf,
    paritySettingKey,
} from "../../services/parityRuntime";
import { isOnline, onClientChange } from "../../services/telegram";
import { uploadScope, uploadScopeSignal } from "../../services/uploadLog";
import { formatSize } from "../../utils/format";
import { sameParts } from "../../utils/integrityStatus";
import { protectErrorMessage } from "../../utils/protectMessages";
import { validateParity } from "../../utils/recoveryIds";

const runtime = createParityRuntime();
const online = () => navigator.onLine && isOnline();
function subscribeOnline(callback) {
    const unsubscribe = onClientChange(callback);
    const timer = window.setInterval(callback, 1000);
    window.addEventListener("online", callback);
    window.addEventListener("offline", callback);
    return () => {
        unsubscribe();
        window.clearInterval(timer);
        window.removeEventListener("online", callback);
        window.removeEventListener("offline", callback);
    };
}

function initialLevel() {
    try {
        return parityLevelOf(localStorage.getItem(paritySettingKey)) || 1;
    } catch {
        return 1;
    }
}

function shardNames(scan) {
    return scan.shards
        .filter((s) => s.status === "bad")
        .map(
            (s) =>
                `${s.kind === "data" ? "phần dữ liệu" : "phần dự phòng"} ${s.ordinal + 1}`,
        )
        .join(", ");
}

function sameParity(a, b) {
    if (!a || !b) return a === b;
    return (
        a.uuid === b.uuid &&
        a.indexId === b.indexId &&
        sameParts(a.parts, b.parts)
    );
}

export default function ProtectionRow({ record }) {
    const connected = useSyncExternalStore(subscribeOnline, online);
    const [available, setAvailable] = useState(false);
    const [view, setView] = useState(record);
    const [running, setRunning] = useState(null);
    const [progress, setProgress] = useState(0);
    const [notice, setNotice] = useState("");
    const [scan, setScan] = useState(null);
    const [dialog, setDialog] = useState(null);
    const [level, setLevel] = useState(initialLevel);
    const current = useRef(null);
    const mounted = useRef(false);
    const latestProp = useRef(record);
    latestProp.current = record;
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            current.current?.abort();
        };
    }, []);
    useEffect(() => {
        setView(record);
        setScan(null);
        setNotice("");
    }, [record]);
    useEffect(() => {
        let active = true;
        if (PARITY && SLICE_INTEGRITY)
            runtime
                .isAvailable()
                .then((value) => {
                    if (active) setAvailable(value);
                })
                .catch(() => {
                    if (active) setAvailable(false);
                });
        return () => {
            active = false;
        };
    }, [connected]);

    async function run(action) {
        if (current.current || !online()) return;
        const scope = uploadScope();
        if (!scope) return;
        const original = getRecord(view.id);
        if (
            !original ||
            !sameParts(original.parts, view.parts) ||
            !sameParity(original.parity, view.parity)
        ) {
            setScan(null);
            setNotice("Tệp đã thay đổi; hãy kiểm tra lại.");
            return;
        }
        const parts = original.parts.map((part) => ({ ...part }));
        const controller = new AbortController();
        current.current = controller;
        const signal = AbortSignal.any([
            controller.signal,
            uploadScopeSignal(scope),
        ]);
        setDialog(null);
        setRunning(action);
        setProgress(0);
        setNotice("");
        if (action !== "recover") setScan(null);
        try {
            const result = await runtime[action](view.id, {
                signal,
                m: level,
                onProgress: (fraction) => {
                    if (!signal.aborted && mounted.current)
                        setProgress(
                            Math.round(
                                (action === "scan"
                                    ? fraction / 0.3
                                    : fraction) * 100,
                            ),
                        );
                },
            });
            if (!mounted.current) return;
            if (signal.aborted) throw new DOMException("Aborted", "AbortError");
            const latest = getRecord(view.id);
            const expected = parts.map((part, i) => ({
                ...part,
                id:
                    result?.swaps?.find(
                        (s) =>
                            s.kind === "data" &&
                            s.ordinal === i &&
                            s.oldId === part.id,
                    )?.newId ?? part.id,
            }));
            if (
                !result ||
                scope !== uploadScope() ||
                latestProp.current.id !== view.id ||
                !latest ||
                !sameParts(latest.parts, expected) ||
                (action === "scan" &&
                    !sameParity(latest.parity, original.parity))
            ) {
                setScan(null);
                setNotice(
                    "Tệp hoặc tài khoản đã thay đổi; kết quả không còn phù hợp.",
                );
                return;
            }
            setView(latest);
            if (action === "scan") {
                const found = result.scan;
                setScan(found);
                const bad = shardNames(found);
                setNotice(
                    found.verdict.unknown
                        ? `${bad ? `Phát hiện hỏng: ${bad}. ` : ""}Không thể kết luận vì một số phần không có mã băm.`
                        : found.verdict.ok
                          ? found.indexMissing
                              ? "Các phần đều nguyên vẹn, nhưng thiếu chỉ mục phục hồi."
                              : "Các phần đều nguyên vẹn."
                          : `Phát hiện hỏng: ${bad}. ${found.verdict.recoverable ? "Có thể phục hồi." : "Không thể phục hồi."}`,
                );
            } else {
                setScan(null);
                setNotice(
                    action === "protect"
                        ? "Đã bật bảo vệ dữ liệu."
                        : "Đã phục hồi dữ liệu.",
                );
            }
        } catch (error) {
            if (mounted.current)
                setNotice(
                    protectErrorMessage(
                        signal.aborted ? { name: "AbortError" } : error,
                    ),
                );
        } finally {
            if (current.current === controller) current.current = null;
            if (mounted.current) setRunning(null);
        }
    }

    if (!PARITY || !SLICE_INTEGRITY || !available) return null;
    const protectedFile = validateParity(view.parity).ok;
    const shardSize = Math.max(
        ...view.parts.map((part) =>
            part.enc ? encryptedSize(part.size) : part.size,
        ),
    );
    const bad = scan ? shardNames(scan) : "";
    return (
        <Box sx={{ mb: 2 }}>
            <Typography variant="body2" fontWeight={500}>
                Bảo vệ dữ liệu
            </Typography>
            <Typography
                variant="body2"
                color="text.secondary"
                component="div"
                aria-live="polite"
                sx={{ wordBreak: "break-word" }}
            >
                {notice ||
                    (protectedFile
                        ? `Được bảo vệ: chịu được mất ${view.parity.m} phần`
                        : "Chưa có dữ liệu dự phòng")}
                {running && ` — Đang xử lý: ${progress}%`}
            </Typography>
            <Stack direction="row" spacing={1} flexWrap="wrap">
                {protectedFile ? (
                    <>
                        <Button
                            size="small"
                            disabled={Boolean(running) || !connected}
                            onClick={() => run("scan")}
                        >
                            Kiểm tra
                        </Button>
                        <Button
                            size="small"
                            disabled={
                                Boolean(running) ||
                                !connected ||
                                !(
                                    scan?.verdict.recoverable ||
                                    (scan?.verdict.ok && scan?.indexMissing)
                                ) ||
                                scan?.verdict.unknown
                            }
                            onClick={() => setDialog("recover")}
                        >
                            Phục hồi
                        </Button>
                    </>
                ) : (
                    <Button
                        size="small"
                        disabled={Boolean(running) || !connected}
                        onClick={() => setDialog("protect")}
                    >
                        Bật bảo vệ
                    </Button>
                )}
                {running && (
                    <Button
                        size="small"
                        onClick={() => current.current?.abort()}
                    >
                        Dừng
                    </Button>
                )}
            </Stack>
            <Dialog open={Boolean(dialog)} onClose={() => setDialog(null)}>
                <DialogTitle>
                    {dialog === "protect"
                        ? "Bật bảo vệ dữ liệu"
                        : "Phục hồi dữ liệu"}
                </DialogTitle>
                <DialogContent>
                    {dialog === "protect" ? (
                        <>
                            <Typography>
                                Sẽ tải xuống các phần hiện có, rồi tải thêm{" "}
                                {level} phần dự phòng, mỗi phần khoảng{" "}
                                {formatSize(shardSize)}, cùng một chỉ mục phục
                                hồi nhỏ lên cùng tài khoản Telegram. Không thay
                                đổi hoặc xóa dữ liệu hiện có. Cần khoảng{" "}
                                {formatSize(level * shardSize)} chỗ trống tạm.
                            </Typography>
                            <RadioGroup
                                value={level}
                                onChange={(event) =>
                                    setLevel(Number(event.target.value))
                                }
                            >
                                <FormControlLabel
                                    value={1}
                                    control={<Radio />}
                                    label="1 phần dự phòng"
                                />
                                <FormControlLabel
                                    value={2}
                                    control={<Radio />}
                                    label="2 phần dự phòng"
                                />
                            </RadioGroup>
                        </>
                    ) : scan?.verdict.ok && scan?.indexMissing ? (
                        <Typography>
                            Sẽ đọc lại các phần để tạo lại chỉ mục phục hồi nhỏ
                            và tải lên. Không thay đổi hoặc xóa dữ liệu hiện có.
                        </Typography>
                    ) : (
                        <Typography>
                            Sẽ tải xuống dữ liệu cần thiết và tải lại {bad}
                            {scan && !scan.usedIndex
                                ? " cùng chỉ mục phục hồi nếu cần"
                                : ""}
                            . Các bản gốc bị hỏng được giữ lại, không bị xóa.
                            Cần chỗ trống tạm khoảng{" "}
                            {formatSize(
                                (scan?.verdict.badShardCount ?? 0) * shardSize,
                            )}
                            .
                        </Typography>
                    )}
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setDialog(null)}>Hủy</Button>
                    <Button
                        disabled={!connected || Boolean(running)}
                        onClick={() => run(dialog)}
                    >
                        Xác nhận
                    </Button>
                </DialogActions>
            </Dialog>
        </Box>
    );
}

ProtectionRow.propTypes = { record: PropTypes.object.isRequired };
