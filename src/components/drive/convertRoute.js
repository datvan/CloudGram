import { needsConvert } from "../../services/convert.js";

export function needsHelperConvert(item, kind, { localHelper, limitMiB }) {
    return Boolean(
        kind === "video" &&
            item &&
            needsConvert(item) &&
            item.file_id != null &&
            localHelper &&
            item.size > limitMiB * 1024 * 1024,
    );
}
