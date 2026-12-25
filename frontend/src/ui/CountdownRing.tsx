import { useEffect, useRef, useState } from 'react';

interface CountdownRingProps {
  seconds?: number;
  onComplete: () => void;
}

const RADIUS = 42;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const ZERO_HOLD_MS = 260;

// Anel circular minimalista (3 -> 2 -> 1 -> 0) sem ponteiros nem marcadores extras.
export function CountdownRing({ seconds = 3, onComplete }: CountdownRingProps) {
  const [displaySeconds, setDisplaySeconds] = useState<number>(seconds);
  const progressCircleRef = useRef<SVGCircleElement | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    const totalMs = Math.max(1, seconds) * 1_000;
    const startAt = performance.now();
    let rafId: number | null = null;
    let doneTimerId: number | null = null;
    let completed = false;
    let lastShown = seconds;

    setDisplaySeconds(seconds);

    const tick = (now: number): void => {
      const elapsed = Math.max(0, now - startAt);
      const remaining = Math.max(0, totalMs - elapsed);
      const ratio = remaining / totalMs;

      if (progressCircleRef.current) {
        progressCircleRef.current.style.strokeDashoffset = `${CIRCUMFERENCE * (1 - ratio)}`;
      }

      const shown = remaining === 0 ? 0 : Math.min(seconds, Math.ceil(remaining / 1_000));
      if (shown !== lastShown) {
        lastShown = shown;
        setDisplaySeconds(shown);
      }

      if (remaining > 0) {
        rafId = window.requestAnimationFrame(tick);
      } else if (!completed) {
        completed = true;
        doneTimerId = window.setTimeout(() => {
          onCompleteRef.current();
        }, ZERO_HOLD_MS);
      }
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      if (doneTimerId !== null) {
        window.clearTimeout(doneTimerId);
      }
    };
  }, [seconds]);

  return (
    <div className="countdown-ring" aria-live="off">
      <svg
        className="countdown-svg"
        viewBox="0 0 96 96"
        width="96"
        height="96"
        aria-hidden="true"
        focusable="false"
      >
        <circle className="countdown-track" cx="48" cy="48" r={RADIUS} />
        <circle
          ref={progressCircleRef}
          className="countdown-progress"
          cx="48"
          cy="48"
          r={RADIUS}
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={0}
        />
      </svg>
      <output className="countdown-digit" aria-label={`Returning in ${displaySeconds}`}>
        {displaySeconds}
      </output>
    </div>
  );
}
