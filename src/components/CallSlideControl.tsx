import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

export interface CallSlideControlProps {
  variant: "answer" | "reject";
  label: string;
  ariaLabel: string;
  disabled?: boolean;
  onTrigger: () => void;
}

const SLIDE_TRIGGER_THRESHOLD = 0.72;
const TAP_MOVEMENT_THRESHOLD_PX = 6;
const ACCIDENTAL_TAP_WINDOW_MS = 650;
const FALLBACK_MAX_OFFSET_PX = 200;

function SliderArrowIcon({ direction }: { direction: "up" | "down" }) {
  return (
    <svg className="cadux-call-slider-arrow" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      {direction === "up" ? (
        <path
          d="M12 19V5m0 0-5.5 5.5M12 5l5.5 5.5"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M12 5v14m0 0 5.5-5.5M12 19l-5.5-5.5"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

/**
 * Interactive glassmorphism pill slider for Answer / Reject incoming-call actions.
 * Enforces horizontal slide distance to prevent accidental single-tap activations while
 * remaining accessible to keyboard users and screen readers.
 */
export function CallSlideControl({
  variant,
  label,
  ariaLabel,
  disabled = false,
  onTrigger,
}: CallSlideControlProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLButtonElement | null>(null);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    maxOffset: number;
    moved: boolean;
    progress: number;
  } | null>(null);
  const triggeredRef = useRef(false);
  const recentTapRejectedAtRef = useRef(0);

  const [dragging, setDragging] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [offsetPx, setOffsetPx] = useState(0);
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    if (!disabled) return;
    dragRef.current = null;
    setDragging(false);
  }, [disabled]);

  const computeMaxOffset = useCallback(() => {
    const trackWidth = trackRef.current?.clientWidth ?? 0;
    const thumbWidth = thumbRef.current?.offsetWidth ?? 56;
    const usable = trackWidth - thumbWidth - 10;
    return usable > 40 ? usable : FALLBACK_MAX_OFFSET_PX;
  }, []);

  const activateOnce = useCallback(() => {
    if (disabled || triggeredRef.current) return;
    triggeredRef.current = true;
    const maxOffset = computeMaxOffset();
    setDragging(false);
    setOffsetPx(maxOffset);
    setProgress(1);
    setCompleted(true);
    onTrigger();
  }, [computeMaxOffset, disabled, onTrigger]);

  const finishDrag = useCallback((event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const active = dragRef.current;
    if (!active || event.pointerId !== active.pointerId) return;
    dragRef.current = null;

    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore browsers where pointer capture has already ended.
      }
    }

    if (!cancelled && active.progress >= SLIDE_TRIGGER_THRESHOLD && !disabled) {
      activateOnce();
      return;
    }

    if (!active.moved) {
      recentTapRejectedAtRef.current = Date.now();
    }
    setDragging(false);
    setOffsetPx(0);
    setProgress(0);
  }, [activateOnce, disabled]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (disabled || triggeredRef.current || completed) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    const maxOffset = computeMaxOffset();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      maxOffset,
      moved: false,
      progress: 0,
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic/jsdom environments without pointer capture support.
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || event.pointerId !== active.pointerId) return;
    const rawDelta = Math.max(0, event.clientX - active.startX);
    if (rawDelta >= TAP_MOVEMENT_THRESHOLD_PX) {
      active.moved = true;
    }
    const clampedOffset = Math.min(active.maxOffset, rawDelta);
    const nextProgress = active.maxOffset > 0 ? clampedOffset / active.maxOffset : 0;
    active.progress = nextProgress;
    setOffsetPx(clampedOffset);
    setProgress(nextProgress);
  };

  const handleClick = () => {
    if (disabled || triggeredRef.current) return;
    if (Date.now() - recentTapRejectedAtRef.current < ACCIDENTAL_TAP_WINDOW_MS) {
      return;
    }
    activateOnce();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || triggeredRef.current) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      activateOnce();
    }
  };

  const trackStyle = {
    "--slide-offset": `${offsetPx.toFixed(1)}px`,
    "--slide-progress": progress.toFixed(3),
  } as React.CSSProperties;

  return (
    <div
      ref={trackRef}
      className={`cadux-call-slider is-${variant}${dragging ? " is-dragging" : ""}${completed ? " is-completed" : ""}${disabled ? " is-disabled" : ""}`}
      style={trackStyle}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishDrag(event, false)}
      onPointerCancel={(event) => finishDrag(event, true)}
      data-testid={`call-slider-${variant}`}
    >
      <span className="cadux-call-slider-surface" aria-hidden="true">
        <span className="cadux-call-slider-fill" />
      </span>
      <button
        ref={thumbRef}
        type="button"
        className="cadux-call-slider-thumb"
        aria-label={ariaLabel}
        aria-keyshortcuts="Enter Space ArrowRight"
        disabled={disabled}
        draggable={false}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        <SliderArrowIcon direction={variant === "answer" ? "up" : "down"} />
      </button>
      <span className="cadux-call-slider-label">{label}</span>
    </div>
  );
}
