import PropTypes from "prop-types";
import { ListItemIcon, ListSubheader, Menu, MenuItem } from "@mui/material";
import CheckIcon from "@mui/icons-material/Check";
import { subtitleLabels } from "../../utils/subtitles/selection.js";

export default function SubtitleMenu({
    anchor,
    container,
    onClose,
    subtitles,
    hasPosition,
    onResetPosition,
    onStyle,
}) {
    const { matched, others, selected, choose, loading, error, retry } =
        subtitles;
    const labels = subtitleLabels(matched);
    const item = (track, label) => (
        <MenuItem
            key={
                track.embedded
                    ? `embedded:${track.record.id}:${track.id}`
                    : `sidecar:${track.record.id}`
            }
            disabled={track.supported === false}
            onClick={() => {
                choose(track);
                onClose();
            }}
        >
            <ListItemIcon>{selected === track && <CheckIcon />}</ListItemIcon>
            {label}
        </MenuItem>
    );
    return (
        <Menu
            anchorEl={anchor}
            open={Boolean(anchor)}
            onClose={onClose}
            container={container}
            anchorOrigin={{ vertical: "top", horizontal: "right" }}
            transformOrigin={{ vertical: "bottom", horizontal: "right" }}
        >
            <MenuItem
                onClick={() => {
                    choose(null);
                    onClose();
                }}
            >
                <ListItemIcon>{!selected && <CheckIcon />}</ListItemIcon>
                Tắt phụ đề
            </MenuItem>
            <MenuItem onClick={onStyle}>Tuỳ chỉnh giao diện...</MenuItem>
            {hasPosition && (
                <MenuItem
                    onClick={() => {
                        onResetPosition();
                        onClose();
                    }}
                >
                    Đặt lại vị trí phụ đề
                </MenuItem>
            )}
            {loading && (
                <MenuItem disabled>Đang đọc phụ đề trong file…</MenuItem>
            )}
            {error && (
                <MenuItem onClick={retry}>
                    Không đọc được phụ đề trong file
                </MenuItem>
            )}
            {!loading && !error && !matched.length && !others.length && (
                <MenuItem disabled>Không tìm thấy phụ đề</MenuItem>
            )}
            {matched.map((track, i) => item(track, labels[i]))}
            {others.length > 0 && (
                <ListSubheader>File khác trong thư mục</ListSubheader>
            )}
            {others.map((track) => item(track, track.record.name))}
        </Menu>
    );
}

SubtitleMenu.propTypes = {
    anchor: PropTypes.object,
    container: PropTypes.object,
    onClose: PropTypes.func.isRequired,
    subtitles: PropTypes.object.isRequired,
    hasPosition: PropTypes.bool.isRequired,
    onResetPosition: PropTypes.func.isRequired,
    onStyle: PropTypes.func.isRequired,
};
