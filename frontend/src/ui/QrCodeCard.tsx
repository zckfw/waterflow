import { useEffect, useMemo, useRef, useState } from 'react';
import { buildLocalQrSvg } from '../core/qr';

interface QrCodeCardProps {
  value: string | null;
  expiresAtMs: number;
  durationMs: number;
  expired: boolean;
  onReload: () => void;
}

function formatTimer(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1_000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// Exibe o QR quadrado limpo, a barra contínua de expiração e recarga no próprio lugar.
export function QrCodeCard({ value, expiresAtMs, durationMs, expired, onReload }: QrCodeCardProps) {
  const qr = useMemo(() => (value ? buildLocalQrSvg(value) : null), [value]);
  const barFillRef = useRef<HTMLDivElement | null>(null);
  const [label, setLabel] = useState<string>(() =>
    expired ? '00:00' : formatTimer(expiresAtMs - Date.now()),
  );

  useEffect(() => {
    if (expired) {
      setLabel('00:00');
      if (barFillRef.current) {
        barFillRef.current.style.transform = 'scaleX(0)';
      }
      return;
    }

    const safeDuration = Math.max(1_000, durationMs);
    let rafId: number | null = null;
    let lastShown = '';

    const tick = (): void => {
      const remaining = Math.max(0, expiresAtMs - Date.now());
      const ratio = Math.max(0, Math.min(1, remaining / safeDuration));

      if (barFillRef.current) {
        barFillRef.current.style.transform = `scaleX(${ratio})`;
      }

      const formatted = formatTimer(remaining);
      if (formatted !== lastShown) {
        lastShown = formatted;
        setLabel(formatted);
      }

      if (remaining > 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [expiresAtMs, durationMs, expired]);

  return (
    <section className="qr-stage" aria-live="polite">
      <p className="qr-caption">Scan the QR code with your iPhone for motion control.</p>

      <div className={expired ? 'qr-box qr-box-expired' : 'qr-box'}>
        {qr ? (
          <svg
            className="qr-svg"
            viewBox={`0 0 ${qr.size} ${qr.size}`}
            shapeRendering="crispEdges"
            role="img"
            aria-label={expired ? 'Expired QR code' : 'QR code to pair your iPhone'}
            focusable="false"
          >
            <rect width={qr.size} height={qr.size} fill="#ffffff" />
            <path d={qr.pathData} fill="#000000" />
          </svg>
        ) : (
          <div className="qr-placeholder" aria-hidden="true" />
        )}

        {expired ? (
          <div className="qr-expired-scrim">
            <button type="button" className="qr-reload-btn" onClick={onReload}>
              <span className="qr-reload-circle" aria-hidden="true">
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path
                    d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9"
                    stroke="#ffffff"
                    strokeWidth="2.1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M19.5 4.5V9H15"
                    stroke="#ffffff"
                    strokeWidth="2.1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span className="qr-reload-label">Reload QR</span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="qr-timer-block">
        <div className="qr-progress-track" aria-hidden="true">
          <div ref={barFillRef} className="qr-progress-fill" />
        </div>
        <div className="qr-timer-row">
          <span className="qr-timer-label">{expired ? 'Invite expired' : 'Expires in'}</span>
          <output className="qr-timer-value">{label}</output>
        </div>
      </div>
    </section>
  );
}
