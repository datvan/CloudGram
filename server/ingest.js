import {
    createHash,
    createPublicKey,
    randomBytes,
    timingSafeEqual,
} from "node:crypto";
import { HttpError } from "./app.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");

function decodeBase64(value, max) {
    if (
        typeof value !== "string" ||
        value.length > Math.ceil(max / 3) * 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            value,
        )
    )
        return null;
    const bytes = Buffer.from(value, "base64");
    return bytes.length &&
        bytes.length <= max &&
        bytes.toString("base64") === value
        ? bytes
        : null;
}

function validateKey(body) {
    if (
        Object.keys(body).some(
            (key) => key !== "publicKey" && key !== "privateBlob",
        )
    )
        throw new HttpError(400, "ingest_bad_key");
    const der = decodeBase64(body.publicKey, 1024);
    const blob = body.privateBlob;
    const iv = decodeBase64(blob?.iv, 12);
    const ct = decodeBase64(blob?.ct, 4096);
    if (
        !der ||
        !blob ||
        typeof blob !== "object" ||
        Array.isArray(blob) ||
        Object.keys(blob).some((key) => !["v", "iv", "ct"].includes(key)) ||
        blob.v !== 1 ||
        iv?.length !== 12 ||
        !ct
    )
        throw new HttpError(400, "ingest_bad_key");
    try {
        const key = createPublicKey({ key: der, format: "der", type: "spki" });
        if (
            key.asymmetricKeyType !== "rsa" ||
            key.asymmetricKeyDetails?.modulusLength !== 3072 ||
            key.asymmetricKeyDetails?.publicExponent !== 65537n ||
            !key.export({ format: "der", type: "spki" }).equals(der)
        )
            throw new Error();
    } catch {
        throw new HttpError(400, "ingest_bad_key");
    }
    return hash(der).slice(0, 16);
}

export async function authenticateIngestToken(db, request, now = Date.now) {
    const authorization = request.headers.authorization;
    const match =
        typeof authorization === "string" &&
        /^Bearer cgi_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/i.exec(authorization);
    if (!match || !/^[0-9a-f]{12}$/.test(match[1])) return null;
    const candidate = Buffer.from(hash(match[2]), "hex");
    for (const user of Object.values(db.data.users)) {
        const token = user.ingest?.tokens.find((item) => item.id === match[1]);
        if (!token) continue;
        const stored = Buffer.from(token.hash, "hex");
        if (
            stored.length !== candidate.length ||
            !timingSafeEqual(stored, candidate)
        )
            continue;
        const time = now();
        if (token.lastUsedAt === null || time - token.lastUsedAt >= 60_000) {
            token.lastUsedAt = time;
            await db.save();
        }
        return { userId: user.id, tokenId: token.id };
    }
    return null;
}

export class Ingest {
    constructor({ db, authenticate, now }) {
        this.db = db;
        this.authenticate = authenticate;
        this.now = now;
    }

    async putKey(req, res) {
        const { user } = await this.authenticate(req, res);
        const keyId = validateKey(req.body);
        if (user.ingest) {
            if (user.ingest.publicKey !== req.body.publicKey)
                throw new HttpError(409, "ingest_key_exists");
            return { ok: true };
        }
        user.ingest = {
            publicKey: req.body.publicKey,
            keyId,
            privateBlob: req.body.privateBlob,
            createdAt: this.now(),
            tokens: [],
            pending: [],
        };
        await this.db.save();
        return { ok: true };
    }

    async getKey(req, res) {
        const { user } = await this.authenticate(req, res);
        if (!user.ingest) throw new HttpError(404, "ingest_key_missing");
        return {
            publicKey: user.ingest.publicKey,
            privateBlob: user.ingest.privateBlob,
        };
    }

    async createToken(req, res) {
        const { user } = await this.authenticate(req, res);
        if (!user.ingest) throw new HttpError(409, "ingest_key_missing");
        const label =
            typeof req.body.label === "string" ? req.body.label.trim() : "";
        if (
            Object.keys(req.body).some((key) => key !== "label") ||
            !label ||
            label.length > 60
        )
            throw new HttpError(400, "ingest_bad_label");
        if (user.ingest.tokens.length >= 5)
            throw new HttpError(409, "too_many_tokens");
        let id;
        do {
            id = randomBytes(6).toString("hex");
        } while (user.ingest.tokens.some((item) => item.id === id));
        const secret = randomBytes(32).toString("base64url");
        const createdAt = this.now();
        user.ingest.tokens.push({
            id,
            hash: hash(secret),
            label,
            createdAt,
            lastUsedAt: null,
        });
        await this.db.save();
        return { id, token: `cgi_${id}_${secret}`, label, createdAt };
    }

    async listTokens(req, res) {
        const { user } = await this.authenticate(req, res);
        return (user.ingest?.tokens ?? []).map(
            ({ id, label, createdAt, lastUsedAt }) => ({
                id,
                label,
                createdAt,
                lastUsedAt,
            }),
        );
    }

    async revokeToken(req, res) {
        const { user } = await this.authenticate(req, res);
        const tokens = user.ingest?.tokens;
        const index =
            tokens?.findIndex((item) => item.id === req.params.id) ?? -1;
        if (index < 0) throw new HttpError(404, "ingest_token_missing");
        tokens.splice(index, 1);
        await this.db.save();
        res.noContent();
    }

    async pubkey(req) {
        const auth = await authenticateIngestToken(this.db, req, this.now);
        if (!auth) throw new HttpError(401, "invalid_ingest_token");
        const user = Object.values(this.db.data.users).find(
            (item) => item.id === auth.userId,
        );
        return { publicKey: user.ingest.publicKey, keyId: user.ingest.keyId };
    }
}
