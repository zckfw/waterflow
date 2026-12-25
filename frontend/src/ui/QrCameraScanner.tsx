import { useCallback, useEffect, useRef, useState } from 'react';
import type { ParsedInvite } from '../core/protocol';
import { parseInviteUrl } from '../core/protocol';
import { GlassButton } from '../lib/liquid-glass';

interface QrCameraScannerProps {
  onScan: (invite: ParsedInvite) => void;
  onCancel: () => void;
}

type ScannerStatus =
  | { kind: 'starting' }
  | { kind: 'scanning'; hint: string | null }
  | { kind: 'paused'; message: string }
  | { kind: 'denied'; message: string };

const SCAN_INTERVAL_MS = 140;
const MAX_FRAME_DIM = 480;

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignora erro ao encerrar faixa já interrompida.
    }
  }
}

// Leitor embutido mascarado (estilo iOS) com janela quadrada central e liberação garantida da câmera.
export function QrCameraScanner({ onScan, onCancel }: QrCameraScannerProps) {
  const [status, setStatus] = useState<ScannerStatus>({ kind: 'starting' });

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const sessionSeqRef = useRef<number>(0);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  const stopCamera = useCallback(() => {
    sessionSeqRef.current += 1;
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    const activeStream = streamRef.current;
    streamRef.current = null;
    stopStreamTracks(activeStream);
    if (videoRef.current && videoRef.current.srcObject === activeStream) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const startCamera = useCallback(async () => {
    stopCamera();
    const seq = sessionSeqRef.current;
    setStatus({ kind: 'starting' });

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      setStatus({
        kind: 'denied',
        message: 'Camera access is unavailable here. Use the iPhone Camera app.',
      });
      return;
    }

    let jsQR: typeof import('jsqr').default;
    try {
      const mod = await import('jsqr');
      jsQR = mod.default;
    } catch {
      if (sessionSeqRef.current === seq) {
        setStatus({
          kind: 'denied',
          message: 'QR decoder could not load. Use the iPhone Camera app.',
        });
      }
      return;
    }

    if (sessionSeqRef.current !== seq) {
      return;
    }

    let localStream: MediaStream | null = null;
    const cleanupLocal = (): void => {
      stopStreamTracks(localStream);
      if (streamRef.current === localStream) {
        streamRef.current = null;
      }
      if (videoRef.current && videoRef.current.srcObject === localStream) {
        videoRef.current.srcObject = null;
      }
      localStream = null;
    };

    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });

      if (sessionSeqRef.current !== seq) {
        cleanupLocal();
        return;
      }

      const video = videoRef.current;
      if (!video) {
        cleanupLocal();
        return;
      }

      streamRef.current = localStream;
      video.srcObject = localStream;
      await video.play();

      if (sessionSeqRef.current !== seq) {
        cleanupLocal();
        return;
      }

      const canvas = canvasRef.current ?? document.createElement('canvas');
      canvasRef.current = canvas;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        cleanupLocal();
        setStatus({
          kind: 'denied',
          message: 'Camera preview is unavailable here. Use the iPhone Camera app.',
        });
        return;
      }

      setStatus({ kind: 'scanning', hint: null });
      const expectedOrigin = window.location.origin;
      let lastVideoTime = -1;

      scanTimerRef.current = window.setInterval(() => {
        if (
          sessionSeqRef.current !== seq ||
          video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
        ) {
          return;
        }
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (vw <= 0 || vh <= 0 || video.currentTime === lastVideoTime) {
          return;
        }
        lastVideoTime = video.currentTime;

        try {
          const cropSize = Math.min(vw, vh);
          const sx = Math.floor((vw - cropSize) / 2);
          const sy = Math.floor((vh - cropSize) / 2);
          const targetDim = Math.min(MAX_FRAME_DIM, cropSize);

          if (canvas.width !== targetDim || canvas.height !== targetDim) {
            canvas.width = targetDim;
            canvas.height = targetDim;
          }

          ctx.drawImage(video, sx, sy, cropSize, cropSize, 0, 0, targetDim, targetDim);
          const frame = ctx.getImageData(0, 0, targetDim, targetDim);
          const decoded = jsQR(frame.data, targetDim, targetDim, {
            inversionAttempts: 'dontInvert',
          });

          if (!decoded?.data) {
            return;
          }

          const parsed = parseInviteUrl(decoded.data, expectedOrigin);
          if (parsed) {
            stopCamera();
            onScanRef.current(parsed);
          } else {
            setStatus({ kind: 'scanning', hint: 'Point at the BallNinja QR code.' });
          }
        } catch {
          stopCamera();
          setStatus({
            kind: 'denied',
            message: 'Camera frame could not be read. Try again or use the iPhone Camera app.',
          });
        }
      }, SCAN_INTERVAL_MS);
    } catch {
      cleanupLocal();
      if (sessionSeqRef.current === seq) {
        setStatus({
          kind: 'denied',
          message: 'Camera permission was denied. Allow access or use the iPhone Camera app.',
        });
      }
    }
  }, [stopCamera]);

  useEffect(() => {
    const handleVisibilityChange = (): void => {
      if (document.hidden) {
        stopCamera();
        setStatus({
          kind: 'paused',
          message: 'Camera paused while tab was hidden.',
        });
      }
    };

    window.addEventListener('pagehide', stopCamera);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    void startCamera();

    return () => {
      window.removeEventListener('pagehide', stopCamera);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopCamera();
    };
  }, [startCamera, stopCamera]);

  const handleCancel = useCallback(() => {
    stopCamera();
    onCancel();
  }, [stopCamera, onCancel]);

  const handleRetry = useCallback(() => {
    void startCamera();
  }, [startCamera]);

  const showFallback = status.kind === 'denied' || status.kind === 'paused';

  return (
    <div className="scanner-overlay" role="dialog" aria-modal="true" aria-label="Scan QR Code">
      <div className="scanner-stage">
        <div className="scanner-aperture">
          <video
            ref={videoRef}
            className="scanner-video"
            playsInline
            muted
            autoPlay
            tabIndex={-1}
          />

          {showFallback ? (
            <div className="scanner-fallback">
              <p className="scanner-fallback-copy">{status.message}</p>
            </div>
          ) : null}

          <svg
            className="scanner-brackets"
            viewBox="0 0 248 248"
            width="248"
            height="248"
            fill="none"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M22 4H14A10 10 0 0 0 4 14v8" />
            <path d="M226 4h8a10 10 0 0 1 10 10v8" />
            <path d="M22 244H14a10 10 0 0 1-10-10v-8" />
            <path d="M226 244h8a10 10 0 0 0 10-10v-8" />
          </svg>
        </div>

        <div className="scanner-copy">
          <h1 className="card-title">Scan QR Code</h1>
          <p className="card-body">
            {status.kind === 'scanning' && status.hint
              ? status.hint
              : 'Align the QR code inside the frame.'}
          </p>
        </div>

        {showFallback ? (
          <div className="scanner-actions">
            <GlassButton variant="secondary" className="btn" onClick={handleCancel}>
              Cancel
            </GlassButton>
            <GlassButton variant="primary" className="btn" onClick={handleRetry}>
              {status.kind === 'paused' ? 'Resume' : 'Try Again'}
            </GlassButton>
          </div>
        ) : (
          <div className="scanner-actions scanner-actions-single">
            <GlassButton variant="secondary" className="btn" onClick={handleCancel}>
              Cancel
            </GlassButton>
          </div>
        )}
      </div>
    </div>
  );
}
