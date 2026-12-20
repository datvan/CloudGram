import { api } from "./api";
import { decryptBytes, encryptBytes, toBase64 } from "./crypto";

const label = "cg-ingest-key-v1";
const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
let state = "pending";
let privateKey = null;
let publicKey = null;
let inFlight = null;
let generation = 0;

export const getIngestKeyState = () => state;
export const getIngestPrivateKey = () => privateKey;
export const getIngestPublicKeyB64 = () => publicKey;

export function clearIngestKey() {
    generation++;
    inFlight = null;
    privateKey = null;
    publicKey = null;
    state = "pending";
}

async function importPrivate(bytes) {
    try {
        return await crypto.subtle.importKey("pkcs8", bytes, algorithm, false, [
            "decrypt",
        ]);
    } finally {
        bytes.fill(0);
    }
}

async function loadKey(dek, client, current) {
    let stored;
    try {
        stored = await client.ingestGetKey();
    } catch (error) {
        if (error.status !== 404 || error.code !== "ingest_key_missing")
            throw error;
        const pair = await crypto.subtle.generateKey(
            {
                ...algorithm,
                modulusLength: 3072,
                publicExponent: new Uint8Array([1, 0, 1]),
            },
            true,
            ["encrypt", "decrypt"],
        );
        const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
        const pkcs8 = new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", pair.privateKey),
        );
        try {
            const blob = { v: 1, ...(await encryptBytes(dek, pkcs8, label)) };
            const publicKey = toBase64(spki);
            if (current !== generation) return;
            try {
                await client.ingestPutKey({ publicKey, privateBlob: blob });
            } catch (putError) {
                if (
                    putError.status !== 409 ||
                    putError.code !== "ingest_key_exists"
                )
                    throw putError;
                stored = await client.ingestGetKey();
            }
            if (!stored) {
                const key = await importPrivate(pkcs8);
                if (current === generation) {
                    privateKey = key;
                    return publicKey;
                }
                return;
            }
        } finally {
            pkcs8.fill(0);
        }
    }
    const bytes = await decryptBytes(dek, stored.privateBlob, label);
    const key = await importPrivate(bytes);
    if (current === generation) {
        privateKey = key;
        return stored.publicKey;
    }
}

export function ensureIngestKey(dek, client = api) {
    if (inFlight) return inFlight;
    const current = generation;
    state = "pending";
    privateKey = null;
    publicKey = null;
    const promise = (async () => {
        try {
            const key = await loadKey(dek, client, current);
            if (current === generation) {
                publicKey = key;
                state = "ready";
            }
        } catch {
            if (current === generation) state = "error";
        } finally {
            if (current === generation) inFlight = null;
        }
    })();
    inFlight = promise;
    return promise;
}
