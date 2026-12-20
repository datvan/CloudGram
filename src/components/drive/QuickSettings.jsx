import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import { useSelector } from "react-redux";
import {
    Alert,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    MenuItem,
    Switch,
    TextField,
    Typography,
} from "@mui/material";
import {
    disableQuick,
    enableQuick,
    getTelegramMode,
} from "../../services/account";
import { PARITY, SHARED_TELEGRAM } from "../../config/features";
import {
    parityLevelOf,
    paritySettingKey,
} from "../../services/parityRuntime.js";
import { describeError } from "../../services/api";
import IngestDialog from "./IngestDialog";

export default function QuickSettings({
    open,
    onClose,
    onPasswordRequired,
    onMigrate,
}) {
    const quick = useSelector((state) => state.auth.quick);
    const admin = useSelector((state) => state.auth.admin);
    const [parityLevel, setParityLevel] = useState(() => {
        try {
            return parityLevelOf(localStorage.getItem(paritySettingKey));
        } catch {
            return 1;
        }
    });
    const [confirm, setConfirm] = useState(false);
    const [password, setPassword] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [privateTelegram, setPrivateTelegram] = useState(false);
    const [ingestOpen, setIngestOpen] = useState(false);
    useEffect(() => {
        let active = true;
        if (admin && open && SHARED_TELEGRAM) {
            getTelegramMode()
                .then((mode) => {
                    if (active) setPrivateTelegram(mode === "private");
                })
                .catch(() => {
                    if (active) setPrivateTelegram(false);
                });
        }
        return () => {
            active = false;
        };
    }, [admin, open]);
    useEffect(() => {
        if (open) {
            setIngestOpen(false);
            setConfirm(false);
            setPassword("");
            setError(null);
            setNotice(null);
        }
    }, [open]);
    async function submit(event) {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
            if (quick) {
                const result = await disableQuick(password);
                if (!result.telegramDeleted)
                    setNotice(
                        'Hãy tự xoá tin nhắn "cloudgram-quick-key-*" trong Tin nhắn đã lưu của Telegram.',
                    );
            } else await enableQuick(password);
            setConfirm(false);
            setPassword("");
        } catch (e) {
            if (e.code === "password_required" && e.status === 403)
                onPasswordRequired();
            else setError(describeError(e));
        }
        setBusy(false);
    }
    return (
        <>
            <Dialog
                open={open}
                onClose={busy ? undefined : onClose}
                fullWidth
                maxWidth="sm"
            >
                <form onSubmit={submit}>
                    <DialogTitle>Đăng nhập nhanh bằng Telegram</DialogTitle>
                    <DialogContent>
                        <Typography variant="body2">
                            Nhập username để đăng nhập; lần đầu trên máy mới cần
                            nhập số điện thoại một lần.
                        </Typography>
                    </DialogContent>
                    <DialogContent>
                        <FormControlLabel
                            control={
                                <Switch
                                    checked={Boolean(quick)}
                                    onChange={() => {
                                        setConfirm(true);
                                        setError(null);
                                    }}
                                    disabled={busy || confirm}
                                />
                            }
                            label={quick ? "Đang bật" : "Đang tắt"}
                        />
                        {confirm && (
                            <>
                                {!quick && (
                                    <Alert severity="warning">
                                        Khoá được lưu trong Tin nhắn đã lưu của
                                        Telegram. Bất kỳ ai đọc được Tin nhắn đã
                                        lưu hoặc chiếm tài khoản Telegram của
                                        bạn đều có thể đăng nhập CloudGram mà
                                        không cần mật khẩu. Hãy để tắt nếu bạn
                                        không chấp nhận điều này.
                                    </Alert>
                                )}
                                <TextField
                                    fullWidth
                                    margin="normal"
                                    label="Mật khẩu CloudGram"
                                    type="password"
                                    autoComplete="current-password"
                                    required
                                    value={password}
                                    onChange={(e) =>
                                        setPassword(e.target.value)
                                    }
                                />
                            </>
                        )}
                        {error && <Alert severity="error">{error}</Alert>}
                        {notice && <Alert severity="warning">{notice}</Alert>}
                        {admin && privateTelegram && SHARED_TELEGRAM && (
                            <Button onClick={onMigrate} disabled={busy}>
                                Chuyển sang Telegram chung
                            </Button>
                        )}
                    </DialogContent>
                    {PARITY && (
                        <DialogContent>
                            <TextField
                                select
                                fullWidth
                                label="Bảo vệ dữ liệu file lớn"
                                value={parityLevel}
                                onChange={(event) => {
                                    const value = parityLevelOf(
                                        event.target.value,
                                    );
                                    setParityLevel(value);
                                    try {
                                        localStorage.setItem(
                                            paritySettingKey,
                                            String(value),
                                        );
                                    } catch {
                                        /* Storage unavailable. */
                                    }
                                }}
                            >
                                <MenuItem value={0}>Tắt</MenuItem>
                                <MenuItem value={1}>1 slice dự phòng</MenuItem>
                                <MenuItem value={2}>2 slice dự phòng</MenuItem>
                            </TextField>
                            <Typography variant="body2">
                                Một slice dự phòng thêm khoảng 33% dung lượng
                                với 3 slice, hoặc 50% với 2 slice; dữ liệu nằm
                                trong cùng tài khoản Telegram.
                            </Typography>
                        </DialogContent>
                    )}
                    <DialogActions>
                        <Button
                            onClick={() => setIngestOpen(true)}
                            disabled={busy}
                        >
                            Kết nối chương trình ngoài
                        </Button>
                        <Button
                            disabled={busy}
                            onClick={
                                confirm
                                    ? () => {
                                          setConfirm(false);
                                          setPassword("");
                                      }
                                    : onClose
                            }
                        >
                            {confirm ? "Huỷ" : "Đóng"}
                        </Button>
                        {confirm && (
                            <Button type="submit" disabled={busy}>
                                {busy ? "Đang xử lý…" : quick ? "Tắt" : "Bật"}
                            </Button>
                        )}
                    </DialogActions>
                </form>
            </Dialog>
            {open && ingestOpen && (
                <IngestDialog open onClose={() => setIngestOpen(false)} />
            )}
        </>
    );
}
QuickSettings.propTypes = {
    open: PropTypes.bool,
    onClose: PropTypes.func.isRequired,
    onPasswordRequired: PropTypes.func.isRequired,
    onMigrate: PropTypes.func.isRequired,
};
