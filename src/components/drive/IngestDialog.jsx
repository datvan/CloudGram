import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    Stack,
    TextField,
    Typography,
} from "@mui/material";
import { api } from "../../services/api";
import { getIngestKeyState } from "../../services/ingestKey";

function errorMessage(error) {
    if (error.code === "too_many_tokens")
        return "Tối đa 5 token, hãy thu hồi bớt";
    if (error.code === "ingest_key_missing") return "Chưa có khoá mã hoá";
    return "Không thể thực hiện, hãy thử lại";
}

export default function IngestDialog({ open, onClose }) {
    const [keyState, setKeyState] = useState(getIngestKeyState);
    const [tokens, setTokens] = useState([]);
    const [label, setLabel] = useState("");
    const [token, setToken] = useState(null);
    const [confirm, setConfirm] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const tokenInput = useRef(null);

    useEffect(() => {
        if (!open) return;
        let active = true;
        setKeyState(getIngestKeyState());
        setTokens([]);
        setLabel("");
        setToken(null);
        setConfirm(null);
        setError(null);
        setBusy(true);
        api.ingestListTokens()
            .then((list) => {
                if (active) setTokens(list);
            })
            .catch((err) => {
                if (active) setError(errorMessage(err));
            })
            .finally(() => {
                if (active) setBusy(false);
            });
        const timer = setInterval(() => setKeyState(getIngestKeyState()), 1000);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [open]);

    async function create(event) {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
            const created = await api.ingestCreateToken(label.trim());
            setToken(created.token);
            setLabel("");
            setTokens(await api.ingestListTokens());
        } catch (err) {
            setError(errorMessage(err));
        } finally {
            setBusy(false);
        }
    }

    async function revoke() {
        setBusy(true);
        setError(null);
        try {
            await api.ingestRevokeToken(confirm.id);
            setConfirm(null);
            setTokens(await api.ingestListTokens());
        } catch (err) {
            setError(errorMessage(err));
        } finally {
            setBusy(false);
        }
    }

    async function copy() {
        try {
            await navigator.clipboard.writeText(token);
        } catch {
            tokenInput.current?.focus();
            tokenInput.current?.select();
        }
    }

    function close() {
        setToken(null);
        onClose();
    }

    return (
        <Dialog
            open={open}
            onClose={busy ? undefined : close}
            maxWidth="sm"
            fullWidth
        >
            <DialogTitle>Kết nối chương trình ngoài</DialogTitle>
            <DialogContent>
                <Stack spacing={2}>
                    <Typography variant="body2" color="text.secondary">
                        Cho chương trình khác (ví dụ gateway Telegram) gửi file
                        lớn thẳng vào ổ. File được mã hoá trước khi rời máy bạn;
                        server không đọc được nội dung hay tên file.
                    </Typography>
                    <Typography variant="body2">
                        {keyState === "ready"
                            ? "Khoá mã hoá đã sẵn sàng"
                            : keyState === "pending"
                            ? "Đang chuẩn bị khoá..."
                            : "Chưa tạo được khoá mã hoá, thử đóng và mở lại"}
                    </Typography>
                    <TextField
                        label="Địa chỉ CloudGram"
                        value={window.location.origin}
                        size="small"
                        fullWidth
                        InputProps={{ readOnly: true }}
                    />
                    <Stack
                        component="form"
                        onSubmit={create}
                        direction="row"
                        spacing={1}
                    >
                        <TextField
                            label="Tên token"
                            value={label}
                            onChange={(event) => setLabel(event.target.value)}
                            inputProps={{ maxLength: 60 }}
                            size="small"
                            fullWidth
                            disabled={
                                busy || keyState !== "ready" || Boolean(token)
                            }
                        />
                        <Button
                            type="submit"
                            disabled={
                                busy ||
                                keyState !== "ready" ||
                                !label.trim() ||
                                Boolean(token)
                            }
                        >
                            Tạo token
                        </Button>
                    </Stack>
                    {token && (
                        <Stack spacing={1}>
                            <Alert severity="warning">
                                Token chỉ hiện một lần
                            </Alert>
                            <TextField
                                label="Token"
                                value={token}
                                inputRef={tokenInput}
                                fullWidth
                                InputProps={{
                                    readOnly: true,
                                    sx: { fontFamily: "monospace" },
                                }}
                            />
                            <Stack direction="row" spacing={1}>
                                <Button onClick={copy}>Sao chép</Button>
                                <Button onClick={() => setToken(null)}>
                                    Đóng
                                </Button>
                            </Stack>
                        </Stack>
                    )}
                    {error && <Alert severity="error">{error}</Alert>}
                    <Typography variant="subtitle2">Token đã tạo</Typography>
                    {tokens.map((item) => (
                        <Stack
                            key={item.id}
                            direction="row"
                            spacing={1}
                            alignItems="center"
                            justifyContent="space-between"
                        >
                            <div>
                                <Typography>{item.label}</Typography>
                                <Typography
                                    variant="caption"
                                    color="text.secondary"
                                >
                                    Tạo:{" "}
                                    {new Date(item.createdAt).toLocaleString(
                                        "vi-VN",
                                    )}{" "}
                                    ·{" "}
                                    {item.lastUsedAt
                                        ? `Dùng gần nhất: ${new Date(
                                              item.lastUsedAt,
                                          ).toLocaleString("vi-VN")}`
                                        : "chưa dùng"}
                                </Typography>
                            </div>
                            {confirm?.id === item.id ? (
                                <Stack direction="row">
                                    <Button
                                        onClick={() => setConfirm(null)}
                                        disabled={busy}
                                    >
                                        Huỷ
                                    </Button>
                                    <Button
                                        onClick={revoke}
                                        disabled={busy}
                                        color="error"
                                    >
                                        Xác nhận thu hồi
                                    </Button>
                                </Stack>
                            ) : (
                                <Button
                                    onClick={() => setConfirm(item)}
                                    disabled={busy}
                                >
                                    Thu hồi
                                </Button>
                            )}
                        </Stack>
                    ))}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={close} disabled={busy}>
                    Đóng
                </Button>
            </DialogActions>
        </Dialog>
    );
}

IngestDialog.propTypes = {
    open: PropTypes.bool,
    onClose: PropTypes.func.isRequired,
};
