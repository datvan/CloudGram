import { useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    Typography,
} from "@mui/material";
import { NameDialog } from "./Dialogs";
import {
    decideRemaining,
    validBasename,
} from "../../services/duplicateDecisions";
import { formatSize } from "../../utils/format";

export default function DuplicateDialog({ items, onResolve, onCancel }) {
    const [decisions, setDecisions] = useState(() =>
        Array(items.length).fill(null),
    );
    const [applyAll, setApplyAll] = useState(false);
    const [renaming, setRenaming] = useState(false);
    const [error, setError] = useState(false);
    const finished = useRef(false);
    const index = decisions.findIndex((decision) => !decision);
    const item = items[index];

    function cancel() {
        if (finished.current) return;
        finished.current = true;
        onCancel();
    }

    function choose(decision, all = false) {
        if (finished.current) return;
        const next = decideRemaining(decisions, index, decision, all);
        setDecisions(next);
        setApplyAll(false);
        setError(false);
        if (next.every(Boolean)) {
            finished.current = true;
            onResolve(next, all ? decision.action : null);
        }
    }

    if (!item) return null;
    const names = [...(item.matches ?? []), ...(item.batchMatches ?? [])].map(
        (match) => match.name,
    );

    return (
        <>
            <Dialog
                open
                onClose={cancel}
                maxWidth="sm"
                fullWidth
                aria-labelledby="duplicate-title"
            >
                <DialogTitle id="duplicate-title">
                    Tệp có nội dung trùng
                </DialogTitle>
                <DialogContent>
                    <Typography>
                        {" "}
                        {index + 1} / {items.length}: {item.file.name} (
                        {formatSize(item.file.size)})
                    </Typography>
                    <Typography variant="body2">
                        Hủy dừng batch này và các batch sau; batch đã xếp hàng
                        vẫn tiếp tục.
                    </Typography>
                    <Typography variant="body2">
                        Trùng nội dung với: {names.join(", ")}
                    </Typography>
                    {error && (
                        <Alert severity="error">
                            Tên không hợp lệ. Không dùng dấu gạch chéo, ký tự
                            điều khiển, tên trống, dấu chấm hoặc hai dấu chấm.
                        </Alert>
                    )}
                    <FormControlLabel
                        control={
                            <Checkbox
                                checked={applyAll}
                                onChange={(event) =>
                                    setApplyAll(event.target.checked)
                                }
                            />
                        }
                        label="Áp dụng bỏ qua hoặc giữ cả hai cho các tệp còn lại"
                    />
                </DialogContent>
                <DialogActions>
                    <Button onClick={cancel}>Hủy</Button>
                    <Button
                        onClick={() => choose({ action: "skip" }, applyAll)}
                    >
                        Bỏ qua
                    </Button>
                    <Button
                        onClick={() => choose({ action: "keep" }, applyAll)}
                    >
                        Giữ cả hai
                    </Button>
                    <Button onClick={() => setRenaming(true)}>Đổi tên</Button>
                </DialogActions>
            </Dialog>
            <NameDialog
                open={renaming}
                title="Đổi tên tệp"
                initial={item.file.name}
                confirmLabel="Đổi tên"
                onClose={cancel}
                onSubmit={(name) => {
                    setRenaming(false);
                    if (!validBasename(name)) {
                        setError(true);
                        return;
                    }
                    choose({ action: "rename", name });
                }}
            />
        </>
    );
}

DuplicateDialog.propTypes = {
    items: PropTypes.arrayOf(
        PropTypes.shape({
            file: PropTypes.object.isRequired,
            matches: PropTypes.array,
            batchMatches: PropTypes.array,
        }),
    ).isRequired,
    onResolve: PropTypes.func.isRequired,
    onCancel: PropTypes.func.isRequired,
};
