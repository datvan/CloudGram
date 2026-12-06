import { useEffect, useState } from "react";
import { useSelector } from "react-redux";
import {
    Alert,
    Checkbox,
    FormControlLabel,
    Stack,
    Typography,
} from "@mui/material";
import { accountName } from "../../services/account";
import { Store } from "../../redux/store";
import { uploadScope, uploadScopeSignal } from "../../services/uploadLog";
import { scanLibraryDuplicates } from "../../services/duplicateScan";
import { startDuplicateSchedule } from "../../services/duplicateSchedule";

const readEnabled = (key) => {
    try {
        return localStorage.getItem(key) === "1";
    } catch {
        return false;
    }
};

export default function useDuplicateSchedule() {
    const phase = useSelector((state) => state.auth.phase);
    const username = accountName();
    const key = `cloudgram:duplicate-night:${username}`;
    const [setting, setSetting] = useState(() => ({
        key,
        enabled: readEnabled(key),
    }));
    const enabled = setting.key === key && setting.enabled;
    const [state, setState] = useState(null);
    useEffect(() => {
        setSetting({ key, enabled: readEnabled(key) });
        setState(null);
    }, [key]);
    useEffect(() => {
        if (!enabled || !username || phase !== "ready") return undefined;
        const scope = uploadScope();
        const stop = startDuplicateSchedule({
            run: scanLibraryDuplicates,
            ready: () =>
                uploadScope() === scope &&
                Store.getState().auth.phase === "ready",
            loadCompleted: () => localStorage.getItem(`${key}:completed`),
            saveCompleted: (day) =>
                localStorage.setItem(`${key}:completed`, day),
            onState: setState,
        });
        const signal = uploadScopeSignal(scope);
        signal?.addEventListener("abort", stop, { once: true });
        return () => {
            signal?.removeEventListener("abort", stop);
            stop();
        };
    }, [enabled, username, key, phase]);
    return (
        <Stack spacing={0.5}>
            <FormControlLabel
                control={
                    <Checkbox
                        checked={enabled}
                        onChange={(event) => {
                            try {
                                localStorage.setItem(
                                    key,
                                    event.target.checked ? "1" : "0",
                                );
                                setSetting({
                                    key,
                                    enabled: event.target.checked,
                                });
                                setState(null);
                            } catch (error) {
                                setState({
                                    status: "error",
                                    message: error.message,
                                });
                            }
                        }}
                    />
                }
                label="Tự quét toàn thư viện 01:00–08:00 mỗi ngày (giờ Việt Nam)"
            />
            <Typography variant="body2" color="text.secondary">
                Chỉ áp dụng cho tài khoản {username} trên trình duyệt này. Cần
                giữ máy thức, tab mở và kết nối Telegram. Không tự xoá file;
                hash đã lưu được dùng lại. Đóng tab hoặc máy ngủ có thể làm gián
                đoạn lịch.
            </Typography>
            {enabled && (
                <Alert severity={state?.status === "error" ? "error" : "info"}>
                    {state?.status === "running"
                        ? `Đang quét đêm: ${state.progress?.scanned ?? 0}/${
                              state.progress?.total ?? 0
                          } file.`
                        : state
                        ? `Lần quét: ${state.status}; ${state.scanned ?? 0}/${
                              state.total ?? 0
                          } file; ${state.groups ?? 0} nhóm trùng; ${
                              state.errors ?? 0
                          } lỗi. ${state.message ?? ""}`
                        : "Đã bật lịch. Tự bắt đầu trong khung 01:00–08:00 khi tài khoản sẵn sàng."}
                </Alert>
            )}
        </Stack>
    );
}
