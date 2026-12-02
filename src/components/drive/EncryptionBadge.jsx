import PropTypes from "prop-types";
import { Tooltip } from "@mui/material";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import LockOpenIcon from "@mui/icons-material/LockOpen";

import { isEncrypted } from "../../services/fileCrypto";

export default function EncryptionBadge({ item }) {
    if (!item || item.type !== "file" || item.file_id == null) return null;

    const encrypted =
        isEncrypted(item) &&
        (!item.parts?.length || item.parts.every((part) => part.enc));
    return (
        <Tooltip title={encrypted ? "Đã mã hoá" : "Chưa mã hoá"}>
            {encrypted ? (
                <LockOutlinedIcon color="success" sx={{ fontSize: 16 }} />
            ) : (
                <LockOpenIcon color="error" sx={{ fontSize: 16 }} />
            )}
        </Tooltip>
    );
}

EncryptionBadge.propTypes = { item: PropTypes.object };
