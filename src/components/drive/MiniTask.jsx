import PropTypes from "prop-types";
import {
    Box,
    Button,
    LinearProgress,
    Paper,
    Portal,
    Stack,
    Typography,
} from "@mui/material";

const containerId = "drive-mini-task-stack";

export function MiniTaskStack() {
    return (
        <Box
            id={containerId}
            sx={{
                position: "fixed",
                left: 0,
                bottom: 72,
                width: 352,
                p: 2,
                maxWidth: {
                    xs: "calc(100vw - 72px)",
                    sm: "100vw",
                },
                display: "flex",
                flexDirection: "column-reverse",
                gap: 1,
                maxHeight: "calc(100vh - 176px)",
                overflowY: "auto",
                pointerEvents: "none",
                zIndex: 1250,
            }}
        />
    );
}

export default function MiniTask({
    title,
    text,
    progress,
    error,
    onExpand,
    children,
}) {
    return (
        <Portal container={() => document.getElementById(containerId)}>
            <Paper
                elevation={8}
                role="region"
                aria-label={title}
                sx={{
                    px: 1.5,
                    py: 1,
                    flexShrink: 0,
                    pointerEvents: "auto",
                    border: 1,
                    borderColor: "divider",
                }}
            >
                <Typography variant="subtitle2" noWrap>
                    {title}
                </Typography>
                <Typography
                    variant="body2"
                    color={error ? "error" : undefined}
                    sx={{
                        my: 0.5,
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                    }}
                >
                    {text}
                </Typography>
                {progress !== undefined && (
                    <LinearProgress
                        variant={
                            progress === null ? "indeterminate" : "determinate"
                        }
                        value={progress ?? 0}
                    />
                )}
                <Stack
                    direction="row"
                    spacing={1}
                    sx={{
                        mt: 0.5,
                        "& .MuiButton-root": {
                            whiteSpace: "nowrap",
                            px: 0.75,
                        },
                    }}
                >
                    <Button size="small" variant="outlined" onClick={onExpand}>
                        Mở rộng
                    </Button>
                    {children}
                </Stack>
            </Paper>
        </Portal>
    );
}

MiniTask.propTypes = {
    title: PropTypes.string.isRequired,
    text: PropTypes.string.isRequired,
    progress: PropTypes.number,
    error: PropTypes.bool,
    onExpand: PropTypes.func.isRequired,
    children: PropTypes.node,
};
