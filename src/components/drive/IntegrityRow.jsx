import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import PropTypes from "prop-types";
import { Box, Button, Stack, Typography } from "@mui/material";
import { getClient, isOnline, onClientChange } from "../../services/telegram";
import { getRecord, update } from "../../services/drive";
import { uploadScope, uploadScopeSignal } from "../../services/uploadLog";
import { quickVerify, deepVerify } from "../../services/verifySlices";
import { formatDateTime } from "../../utils/format";
import { applyResult, sameParts, statusOf } from "../../utils/integrityStatus";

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

const online = () => navigator.onLine && isOnline();

export default function IntegrityRow({ record }) {
    const connected = useSyncExternalStore(subscribeOnline, online);
    const [running, setRunning] = useState(null);
    const [progress, setProgress] = useState(0);
    const [notice, setNotice] = useState("");
    const current = useRef(null);
    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            current.current?.abort();
        };
    }, []);

    async function run(level) {
        if (current.current || !online()) return;
        const scope = uploadScope();
        if (!scope) return;
        const controller = new AbortController();
        current.current = controller;
        const signal = AbortSignal.any([
            controller.signal,
            uploadScopeSignal(scope),
        ]);
        signal.addEventListener(
            "abort",
            () => {
                if (mounted.current) setNotice("Đã dừng kiểm tra.");
            },
            { once: true },
        );
        const parts = record.parts.map((part) => ({ ...part }));
        setRunning(level);
        setProgress(0);
        setNotice("");
        try {
            const client = getClient();
            const verify = level === "deep" ? deepVerify : quickVerify;
            const result = await verify(
                client,
                { ...record, parts },
                {
                    signal,
                    onProgress: (fraction) => {
                        if (!signal.aborted && mounted.current)
                            setProgress(Math.round(fraction * 100));
                    },
                },
            );
            if (!mounted.current) return;
            if (signal.aborted || result.reason === "aborted") {
                setNotice("Đã dừng kiểm tra.");
            } else if (result.state === "unknown") {
                setNotice(
                    `Không thể hoàn tất kiểm tra: ${result.reason || "không rõ lý do"}.`,
                );
            } else {
                const latest = getRecord(record.id);
                if (
                    scope !== uploadScope() ||
                    !sameParts(latest?.parts, parts)
                ) {
                    setNotice(
                        "Tệp hoặc tài khoản đã thay đổi; kết quả không được lưu.",
                    );
                } else {
                    update(
                        record.id,
                        applyResult(latest, { ...result, parts }),
                        {
                            preserveModifiedAt: true,
                            preserveContentHash: true,
                        },
                    );
                }
            }
        } catch (error) {
            if (mounted.current)
                setNotice(
                    signal.aborted
                        ? "Đã dừng kiểm tra."
                        : `Không thể hoàn tất kiểm tra: ${error.message}.`,
                );
        } finally {
            if (current.current === controller) current.current = null;
            if (mounted.current) setRunning(null);
        }
    }

    const status = statusOf(record, formatDateTime);
    const color =
        status.tone === "error"
            ? "error.main"
            : status.tone === "warn"
              ? "warning.main"
              : "text.secondary";
    return (
        <Box sx={{ mb: 2 }}>
            <Typography variant="body2" fontWeight={500}>
                Toàn vẹn
            </Typography>
            <Typography
                variant="body2"
                color={color}
                component="div"
                aria-live="polite"
                sx={{ wordBreak: "break-word" }}
            >
                {notice || status.text}
                {running === "deep" && ` — Đang kiểm sâu: ${progress}%`}
                {running === "quick" && " — Đang kiểm nhanh"}
            </Typography>
            <Stack direction="row" spacing={1} flexWrap="wrap">
                <Button
                    size="small"
                    disabled={Boolean(running) || !connected}
                    onClick={() => run("quick")}
                >
                    Kiểm nhanh
                </Button>
                <Button
                    size="small"
                    disabled={Boolean(running) || !connected}
                    onClick={() => run("deep")}
                >
                    Kiểm sâu
                </Button>
                {running && (
                    <Button
                        size="small"
                        onClick={() => current.current?.abort()}
                    >
                        Dừng
                    </Button>
                )}
            </Stack>
        </Box>
    );
}

IntegrityRow.propTypes = { record: PropTypes.object.isRequired };
