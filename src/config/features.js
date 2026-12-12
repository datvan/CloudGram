// Feature flags: like security.js, only the literal "0" switches one off.
// VITE_FEATURE_SPLIT_LARGE=0 and a rebuild: files over Telegram's limit are
// no longer caught before upload (the behavior from before this feature).
export const SPLIT_LARGE = import.meta.env.VITE_FEATURE_SPLIT_LARGE !== "0";

// VITE_FEATURE_LOCAL_HELPER=0 and a rebuild: the dialog for a file over the
// limit only shows the command to cut it by hand, with no helper program.
export const LOCAL_HELPER = import.meta.env.VITE_FEATURE_LOCAL_HELPER !== "0";

export const DIAG_LOG = import.meta.env.VITE_FEATURE_DIAG_LOG !== "0";
export const SHARED_TELEGRAM =
    import.meta.env.VITE_FEATURE_SHARED_TELEGRAM !== "0";

export const FILE_ENCRYPTION =
    import.meta.env.VITE_FEATURE_FILE_ENCRYPTION !== "0";

export const SLICE_INTEGRITY =
    import.meta.env.VITE_FEATURE_SLICE_INTEGRITY !== "0";

export const PARITY = import.meta.env.VITE_FEATURE_PARITY !== "0";

// VITE_FEATURE_SPLIT_RAW=0 and a rebuild: a file over the limit is stopped
// again (the dialog above), instead of going up as several messages that
// the drive shows and plays as one file. Files already sent that way keep
// working: reading them does not depend on this switch.
export const SPLIT_RAW = import.meta.env.VITE_FEATURE_SPLIT_RAW !== "0";

// VITE_FEATURE_EXTERNAL_PLAYER=0 and a rebuild: no "open in PotPlayer / VLC /
// mpv" button; videos play only in the page (which needs no helper program).
export const EXTERNAL_PLAYER =
    import.meta.env.VITE_FEATURE_EXTERNAL_PLAYER !== "0";

// VITE_PLAY_DIRECT_URL, e.g. https://up.example.com:8444: where the tab puts the
// chunks of a video for an outside player, without Cloudflare in between
// (whose way to the VPS is slow for uploads). Empty or unset: same address as
// the page. The server side is deploy/vps-direct-upload.sh.
export const PLAY_DIRECT = (import.meta.env.VITE_PLAY_DIRECT_URL ?? "").replace(
    /\/+$/,
    "",
);
