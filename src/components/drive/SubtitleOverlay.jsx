import { useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { styleCss } from "../../utils/subtitles/style.js";
import {
    clampBlock,
    locateBlock,
    saveBlock,
} from "../../utils/subtitles/position.js";

function Cue({ cue, background }) {
    const node = useRef(null);
    useLayoutEffect(() => {
        const element = node.current;
        if (typeof cue === "string") element.textContent = cue;
        else element.replaceChildren(cue.getCueAsHTML());
        return () => element.replaceChildren();
    }, [cue]);
    return (
        <div>
            <span
                ref={node}
                style={{
                    background,
                    padding: "0.05em 0.2em",
                    boxDecorationBreak: "clone",
                    WebkitBoxDecorationBreak: "clone",
                    whiteSpace: "pre-wrap",
                }}
            />
        </div>
    );
}

Cue.propTypes = {
    cue: PropTypes.oneOfType([PropTypes.object, PropTypes.string]).isRequired,
    background: PropTypes.string.isRequired,
};

export default function SubtitleOverlay({
    cues,
    style,
    bottom,
    position,
    onPosition,
    onClick,
    onDoubleClick,
}) {
    const overlay = useRef(null);
    const block = useRef(null);
    const drag = useRef(null);
    const suppressClick = useRef(false);
    const suppressDouble = useRef(false);
    const [layout, setLayout] = useState({ left: 0, top: 0 });
    const [dragging, setDragging] = useState(false);
    const { backgroundColor, ...textStyle } = styleCss(style);

    useLayoutEffect(() => {
        const update = () => {
            const player = {
                width: overlay.current.clientWidth,
                height: overlay.current.clientHeight,
            };
            const size = {
                width: block.current.offsetWidth,
                height: block.current.offsetHeight,
            };
            if (!player.width || !player.height) return;
            setLayout(
                drag.current?.moved
                    ? clampBlock(
                          drag.current.left,
                          drag.current.top,
                          player,
                          size,
                      )
                    : locateBlock(
                          position,
                          player,
                          size,
                          drag.current ? 0 : bottom,
                      ),
            );
        };
        const observer = new ResizeObserver(update);
        observer.observe(overlay.current);
        observer.observe(block.current);
        update();
        return () => observer.disconnect();
    }, [position, bottom, cues, dragging]);

    const measure = () => ({
        player: {
            width: overlay.current.clientWidth,
            height: overlay.current.clientHeight,
        },
        size: {
            width: block.current.offsetWidth,
            height: block.current.offsetHeight,
        },
    });
    const start = (event) => {
        if (drag.current || event.button !== 0) return;
        suppressClick.current = false;
        drag.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: layout.left,
            top: layout.top,
            originLeft: layout.left,
            originTop: layout.top,
            moved: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const move = (event) => {
        const current = drag.current;
        if (!current || current.id !== event.pointerId) return;
        const dx = event.clientX - current.x;
        const dy = event.clientY - current.y;
        if (!current.moved && Math.hypot(dx, dy) < 4) return;
        current.moved = true;
        const { player, size } = measure();
        const next = clampBlock(
            current.originLeft + dx,
            current.originTop + dy,
            player,
            size,
        );
        current.left = next.left;
        current.top = next.top;
        setDragging(true);
        setLayout(next);
    };
    const finish = (event, cancelled = false) => {
        const current = drag.current;
        if (!current || current.id !== event.pointerId) return;
        drag.current = null;
        if (current.moved) {
            suppressClick.current = !cancelled;
            suppressDouble.current = true;
            if (!cancelled) {
                const { player, size } = measure();
                if (player.width && player.height)
                    onPosition(
                        saveBlock(current.left, current.top, player, size),
                    );
            }
        }
        setDragging(false);
    };
    return (
        <div
            ref={overlay}
            data-testid="subtitle-overlay"
            style={{
                position: "absolute",
                inset: 0,
                containerType: "size",
                pointerEvents: "none",
            }}
        >
            <div
                ref={block}
                data-subtitle-cue-block
                onPointerDown={start}
                onPointerMove={move}
                onPointerUp={finish}
                onPointerCancel={(e) => finish(e, true)}
                onLostPointerCapture={(e) => finish(e, true)}
                onClick={(e) => {
                    if (suppressClick.current) {
                        suppressClick.current = false;
                        e.stopPropagation();
                        return;
                    }
                    if (e.detail === 1) suppressDouble.current = false;
                    onClick(e);
                }}
                onDoubleClick={(e) => {
                    if (!suppressDouble.current) onDoubleClick(e);
                    suppressDouble.current = false;
                }}
                style={{
                    position: "absolute",
                    left: layout.left,
                    top: layout.top,
                    width: "max-content",
                    maxWidth: "90%",
                    maxHeight: "100%",
                    overflow: "hidden",
                    textAlign: "center",
                    ...textStyle,
                    lineHeight: 1.3,
                    pointerEvents: cues.length || dragging ? "auto" : "none",
                    cursor: dragging ? "grabbing" : "grab",
                    touchAction: "none",
                }}
            >
                {cues.map((cue, index) => (
                    <Cue key={index} cue={cue} background={backgroundColor} />
                ))}
            </div>
        </div>
    );
}

SubtitleOverlay.propTypes = {
    cues: PropTypes.arrayOf(
        PropTypes.oneOfType([PropTypes.object, PropTypes.string]),
    ).isRequired,
    style: PropTypes.object.isRequired,
    bottom: PropTypes.number.isRequired,
    position: PropTypes.object,
    onPosition: PropTypes.func.isRequired,
    onClick: PropTypes.func.isRequired,
    onDoubleClick: PropTypes.func.isRequired,
};
