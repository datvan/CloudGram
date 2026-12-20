import { useState } from "react";
import PropTypes from "prop-types";
import {
    Alert,
    AlertTitle,
    Box,
    Button,
    CircularProgress,
    Collapse,
    Stack,
    Typography,
} from "@mui/material";
import { describeHelperState } from "../../services/helperStatus";

export default function HelperStatus({ state, need, command, onRecheck }) {
    const [copied, setCopied] = useState(false);
    const [showTip, setShowTip] = useState(false);
    const text = describeHelperState(state, { need });
    const commandBox = (
        <Stack direction="row" spacing={1} alignItems="center">
            <Box
                component="code"
                sx={{
                    fontFamily: "monospace",
                    userSelect: "all",
                    overflowWrap: "anywhere",
                    flex: 1,
                    p: 1,
                    bgcolor: "action.hover",
                }}
            >
                {command}
            </Box>
            <Button
                sx={{ minHeight: 44 }}
                onClick={() => {
                    navigator.clipboard
                        ?.writeText(command)
                        .then(() => setCopied(true))
                        .catch(() => {});
                }}
            >
                {copied ? "Đã sao chép" : "Sao chép"}
            </Button>
        </Stack>
    );
    return (
        <Box role="status" aria-live="polite">
            {state === "checking" ? (
                <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    sx={{
                        color: "text.secondary",
                        bgcolor: "action.hover",
                        p: 1,
                    }}
                >
                    <CircularProgress size={18} />{" "}
                    <Typography>{text.title}</Typography>
                </Stack>
            ) : (
                <Alert
                    severity={
                        state === "ready"
                            ? "success"
                            : state === "outdated" || state === "no_extractor"
                            ? "warning"
                            : "error"
                    }
                >
                    <AlertTitle>{text.title}</AlertTitle>
                    {text.subtitle && (
                        <Typography variant="body2">{text.subtitle}</Typography>
                    )}
                    {state === "missing" && (
                        <Box component="ol" sx={{ pl: 3 }}>
                            {text.steps.map((step) => (
                                <li key={step}>{step}</li>
                            ))}
                        </Box>
                    )}
                    {(state === "missing" ||
                        state === "outdated" ||
                        state === "lost") &&
                        commandBox}
                    {state === "missing" && (
                        <>
                            <Stack
                                direction="row"
                                spacing={1}
                                alignItems="center"
                                sx={{ mt: 1 }}
                            >
                                <CircularProgress size={16} />
                                <Typography variant="body2">
                                    {text.waiting}
                                </Typography>
                            </Stack>
                        </>
                    )}
                    {state === "missing" && (
                        <>
                            <Button
                                sx={{ minHeight: 44 }}
                                onClick={() => setShowTip(!showTip)}
                                aria-expanded={showTip}
                            >
                                {showTip ? "Ẩn gợi ý" : text.tipTitle}
                            </Button>
                            <Collapse in={showTip}>
                                <Typography variant="body2">
                                    {text.tipBody}
                                </Typography>
                            </Collapse>
                        </>
                    )}
                    {state === "no_extractor" && (
                        <Stack direction="row" spacing={1}>
                            <Button
                                sx={{ minHeight: 44 }}
                                href={
                                    need === "video" || need === "convert"
                                        ? "https://ffmpeg.org/download.html"
                                        : "https://www.7-zip.org/"
                                }
                                target="_blank"
                                rel="noopener noreferrer"
                            >
                                {need === "video" || need === "convert"
                                    ? "Tải ffmpeg"
                                    : "Tải 7-Zip"}
                            </Button>
                            <Button sx={{ minHeight: 44 }} onClick={onRecheck}>
                                Kiểm tra lại
                            </Button>
                        </Stack>
                    )}
                </Alert>
            )}
        </Box>
    );
}

HelperStatus.propTypes = {
    state: PropTypes.oneOf([
        "checking",
        "ready",
        "missing",
        "outdated",
        "no_extractor",
        "lost",
    ]).isRequired,
    need: PropTypes.oneOf(["archive", "video", "convert"]).isRequired,
    command: PropTypes.string.isRequired,
    onRecheck: PropTypes.func.isRequired,
};
