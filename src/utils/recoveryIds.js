import { messagesOf } from "./splitPlan.js";

export const PARITY_NAME_PREFIX = "cloudgram-parity-v1-";
export const INDEX_NAME_PREFIX = "cloudgram-recovery-index-v1-";
export const PARITY_CAPTION = "cgparity1";
export const INDEX_CAPTION = "cgrindex1";

const UUID =
    "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const uuidPattern = new RegExp(`^${UUID}$`);
const parityNamePattern = new RegExp(
    `^${PARITY_NAME_PREFIX}(${UUID})-(?!000)[0-9]{3}\\.bin$`,
);
const indexNamePattern = new RegExp(`^${INDEX_NAME_PREFIX}(${UUID})\\.bin$`);
const positiveInteger = (value) => Number.isInteger(value) && value > 0;

export const buildParityName = (uuid, ordinal) =>
    `${PARITY_NAME_PREFIX}${uuid}-${String(ordinal).padStart(3, "0")}.bin`;
export const buildIndexName = (uuid) => `${INDEX_NAME_PREFIX}${uuid}.bin`;
export const buildCaption = (kind, uuid) =>
    `${kind === "parity" ? PARITY_CAPTION : kind === "index" ? INDEX_CAPTION : ""} ${uuid}`;

export function isRecoveryDocument(name, caption) {
    if (typeof name !== "string" || typeof caption !== "string") return null;
    const normalizedName = name.replaceAll("_", "-");
    const parity = parityNamePattern.exec(normalizedName);
    if (parity && caption === `${PARITY_CAPTION} ${parity[1]}`) return "parity";
    const index = indexNamePattern.exec(normalizedName);
    if (index && caption === `${INDEX_CAPTION} ${index[1]}`) return "index";
    return null;
}

export function parityMessageIdsOf(record) {
    const parity = record?.parity;
    if (
        !parity ||
        typeof parity !== "object" ||
        !Array.isArray(parity.parts) ||
        (parity.retired != null && !Array.isArray(parity.retired))
    )
        return [];
    return [
        ...new Set(
            [
                ...parity.parts.map((part) => part?.id),
                parity.indexId,
                ...(parity.retired ?? []),
            ].filter(positiveInteger),
        ),
    ];
}

export function allMessageIdsOf(record) {
    return [
        ...new Set([
            ...messagesOf(record),
            ...parityMessageIdsOf(record),
            ...[
                record?.thumbnail,
                record?.thumbnailBlob?.message,
                record?.storyboard?.message,
            ].filter((id) => id != null),
        ]),
    ];
}

export function validateParity(parity) {
    const invalid = (reason) => ({ ok: false, reason });
    if (!parity || typeof parity !== "object" || Array.isArray(parity))
        return invalid("parity");
    if (parity.v !== 1 || parity.alg !== "rs256-cauchy")
        return invalid("version or algorithm");
    if (
        !Number.isInteger(parity.k) ||
        parity.k < 2 ||
        ![1, 2].includes(parity.m) ||
        parity.k + parity.m > 255
    )
        return invalid("k or m");
    if (parity.partSize !== 524288 || !positiveInteger(parity.shardSize))
        return invalid("size");
    if (typeof parity.uuid !== "string" || !uuidPattern.test(parity.uuid))
        return invalid("uuid");
    if (
        !Array.isArray(parity.parts) ||
        parity.parts.length !== parity.m ||
        !parity.parts.every(
            (part) =>
                part &&
                positiveInteger(part.id) &&
                positiveInteger(part.size) &&
                part.size === parity.shardSize &&
                (part.partsHash === undefined ||
                    typeof part.partsHash === "string") &&
                (part.alg === undefined || typeof part.alg === "string") &&
                (part.hashSource === undefined ||
                    typeof part.hashSource === "string"),
        )
    )
        return invalid("parts");
    if (
        !positiveInteger(parity.indexId) ||
        (parity.indexHash !== undefined &&
            typeof parity.indexHash !== "string") ||
        (parity.retired !== undefined &&
            (!Array.isArray(parity.retired) ||
                !parity.retired.every(positiveInteger)))
    )
        return invalid("index or retired");
    return { ok: true, reason: null };
}
