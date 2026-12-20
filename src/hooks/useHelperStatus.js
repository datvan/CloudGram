import { useCallback, useEffect, useRef, useState } from "react";
import { LOCAL_HELPER } from "../config/features";
import { createHelperWatcher } from "../services/helperStatus";

export function useHelperStatus({ need, format, enabled }) {
    const [status, setStatus] = useState({ state: "checking", details: null });
    const watcher = useRef(null);
    useEffect(() => {
        if (
            !enabled ||
            ((need === "video" || need === "convert") && !LOCAL_HELPER)
        )
            return;
        const current = createHelperWatcher({
            need,
            format,
            isHidden: () => document.hidden,
            onChange: (state, details) => setStatus({ state, details }),
        });
        watcher.current = current;
        const visibility = () => {
            if (!document.hidden) current.resume();
        };
        document.addEventListener("visibilitychange", visibility);
        current.start();
        return () => {
            document.removeEventListener("visibilitychange", visibility);
            current.stop();
            watcher.current = null;
        };
    }, [enabled, need, format]);
    const refresh = useCallback(
        () => watcher.current?.refresh() ?? Promise.resolve(undefined),
        [],
    );
    return { ...status, refresh };
}
