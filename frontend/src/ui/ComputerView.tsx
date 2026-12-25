import { useCallback, useEffect, useRef, useState } from 'react';
import type { Quaternion } from '../core/protocol';
import { sharedGameAudio } from '../game/audio';
import { GlassButton, GlassCard } from '../lib/liquid-glass';
import type { HostUiState } from '../services/hostSession';
import { HostTransport } from '../services/hostSession';
import { AmbientSkyCanvas } from './AmbientSkyCanvas';
import { CodeInput6 } from './CodeInput6';
import { CountdownRing } from './CountdownRing';
import { GameStage, type GameStageHandle } from './GameStage';
import { QrCodeCard } from './QrCodeCard';

let sharedHost: HostTransport | null = null;
let sharedDisposeTimer: number | null = null;

// Evita criar duas salas ou sockets quando o React StrictMode remonta sincronamente.
function acquireHost(callbacks: ConstructorParameters<typeof HostTransport>[0]): {
  host: HostTransport;
  isNew: boolean;
} {
  if (sharedDisposeTimer !== null) {
    window.clearTimeout(sharedDisposeTimer);
    sharedDisposeTimer = null;
  }
  if (sharedHost) {
    sharedHost.setCallbacks(callbacks);
    return { host: sharedHost, isNew: false };
  }
  const created = new HostTransport(callbacks);
  sharedHost = created;
  return { host: created, isNew: true };
}

function releaseHost(instance: HostTransport): void {
  if (sharedHost !== instance) {
    return;
  }
  if (sharedDisposeTimer !== null) {
    window.clearTimeout(sharedDisposeTimer);
  }
  sharedDisposeTimer = window.setTimeout(() => {
    sharedDisposeTimer = null;
    if (sharedHost === instance) {
      sharedHost = null;
      instance.dispose();
    }
  }, 50);
}

export function ComputerView() {
  const [uiState, setUiState] = useState<HostUiState>({ kind: 'loading' });
  const [retryCountdown, setRetryCountdown] = useState<number>(0);

  const initialPoseRef = useRef<Quaternion | null>(null);
  const hostRef = useRef<HostTransport | null>(null);
  const gameStageRef = useRef<GameStageHandle | null>(null);

  useEffect(() => {
    sharedGameAudio.attachAutoUnlock();

    const { host, isNew } = acquireHost({
      onState: (next) => {
        setUiState(next);
        if (next.kind === 'unavailable' && next.retryAfterSec) {
          setRetryCountdown(next.retryAfterSec);
        } else {
          setRetryCountdown(0);
        }
      },
      onFirstPose: (pose) => {
        initialPoseRef.current = pose;
        gameStageRef.current?.pushPose(pose);
      },
      onPose: (pose) => {
        gameStageRef.current?.pushPose(pose);
      },
      onTrigger: (pressed) => {
        gameStageRef.current?.pushTrigger(pressed);
      },
      onFreeze: () => {
        gameStageRef.current?.handleFreeze();
      },
    });

    hostRef.current = host;

    const handlePageHide = (): void => {
      if (sharedDisposeTimer !== null) {
        window.clearTimeout(sharedDisposeTimer);
        sharedDisposeTimer = null;
      }
      if (sharedHost === host) {
        sharedHost = null;
      }
      host.dispose();
    };

    const handlePageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) {
        void host.start();
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    if (isNew) {
      void host.start();
    }

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      releaseHost(host);
    };
  }, []);

  useEffect(() => {
    if (retryCountdown <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setRetryCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [retryCountdown]);

  const handleCodeComplete = useCallback((code: string) => {
    hostRef.current?.verifyPairCode(code);
  }, []);

  const handleResendCode = useCallback(() => {
    hostRef.current?.resendPairCode();
  }, []);

  const handleCancelPair = useCallback(() => {
    hostRef.current?.cancelPair();
  }, []);

  const handleRenewQr = useCallback(() => {
    void hostRef.current?.renewInvite();
  }, []);

  const handleRetryConnect = useCallback(() => {
    if (retryCountdown > 0) {
      return;
    }
    void hostRef.current?.start();
  }, [retryCountdown]);

  const handleLeaveQueue = useCallback(() => {
    hostRef.current?.leaveQueue();
  }, []);

  const handleRejoinQueue = useCallback(() => {
    hostRef.current?.rejoinQueue();
  }, []);

  if (uiState.kind === 'active') {
    return (
      <main className="viewport viewport-game">
        <GameStage
          ref={gameStageRef}
          initialPose={initialPoseRef.current}
          turnWarningSec={uiState.turnWarningSec}
        />
      </main>
    );
  }

  return (
    <main className="viewport viewport-lobby">
      <AmbientSkyCanvas />
      <div className="lobby-foreground">
        {uiState.kind === 'awaiting_pair' ? (
          <QrCodeCard
            value={uiState.inviteUrl}
            expiresAtMs={uiState.inviteExpiresAtMs}
            durationMs={uiState.inviteDurationMs}
            expired={false}
            onReload={handleRenewQr}
          />
        ) : null}

        {uiState.kind === 'invite_expired' ? (
          <QrCodeCard
            value={null}
            expiresAtMs={0}
            durationMs={120_000}
            expired={true}
            onReload={handleRenewQr}
          />
        ) : null}

        {uiState.kind === 'confirming_pair' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <div className="card-header">
              <h1 className="card-title">Confirm Pairing</h1>
              <p className="card-body">Enter the verification code shown on your iPhone.</p>
            </div>

            <CodeInput6
              disabled={uiState.submitting}
              resetSeq={uiState.resetSeq}
              hasError={uiState.error !== null}
              onComplete={handleCodeComplete}
            />

            {uiState.error ? (
              <output className="card-feedback card-feedback-error">{uiState.error}</output>
            ) : uiState.statusNotice ? (
              <output className="card-feedback">{uiState.statusNotice}</output>
            ) : null}

            <div className="card-actions">
              <GlassButton variant="secondary" className="btn" onClick={handleCancelPair}>
                Cancel
              </GlassButton>
              <GlassButton
                variant="primary"
                className="btn"
                onClick={handleResendCode}
                disabled={uiState.resendDisabled || uiState.submitting}
              >
                Resend Code
              </GlassButton>
            </div>
          </GlassCard>
        ) : null}

        {uiState.kind === 'paired_waiting_pose' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <div className="card-header">
              <h1 className="card-title">Waiting for Movement</h1>
              <p className="card-body">Tilt your iPhone to begin.</p>
            </div>

            <div className="card-actions card-actions-single">
              <GlassButton variant="secondary" className="btn" onClick={handleRenewQr}>
                Cancel
              </GlassButton>
            </div>
          </GlassCard>
        ) : null}

        {uiState.kind === 'queued' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <div className="card-header">
              <h1 className="card-title">Queue Position {uiState.position}</h1>
              <p className="card-body">Waiting for a relay slot to open.</p>
            </div>

            <div className="card-actions card-actions-single">
              <GlassButton variant="secondary" className="btn" onClick={handleLeaveQueue}>
                Leave
              </GlassButton>
            </div>
          </GlassCard>
        ) : null}

        {uiState.kind === 'relay_full' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <div className="card-header">
              <h1 className="card-title">Relay Queue Full</h1>
              <p className="card-body">Try again in a moment or start a new QR code.</p>
            </div>

            <div className="card-actions">
              <GlassButton variant="secondary" className="btn" onClick={handleRenewQr}>
                New QR
              </GlassButton>
              <GlassButton variant="primary" className="btn" onClick={handleRejoinQueue}>
                Try Again
              </GlassButton>
            </div>
          </GlassCard>
        ) : null}

        {uiState.kind === 'turn_ended' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <div className="card-header">
              <h1 className="card-title">Relay Turn Ended</h1>
              <p className="card-body">
                {uiState.reason === 'session_limit'
                  ? 'The maximum relay session duration was reached.'
                  : 'Another session is waiting in the relay queue.'}
              </p>
            </div>

            <div className="card-actions">
              <GlassButton variant="secondary" className="btn" onClick={handleRenewQr}>
                New QR
              </GlassButton>
              <GlassButton variant="primary" className="btn" onClick={handleRejoinQueue}>
                Rejoin Queue
              </GlassButton>
            </div>
          </GlassCard>
        ) : null}

        {uiState.kind === 'session_ended' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <h1 className="card-title">{uiState.title}</h1>
            <CountdownRing seconds={3} onComplete={handleRenewQr} />
            <p className="card-body">Returning to QR code</p>
          </GlassCard>
        ) : null}

        {uiState.kind === 'unavailable' ? (
          <GlassCard className="apple-card apple-card-desktop" aria-live="polite">
            <div className="card-header">
              <h1 className="card-title">Could Not Connect</h1>
              <p className="card-body">
                {retryCountdown > 0
                  ? `Too many requests. Wait ${retryCountdown}s before trying again.`
                  : 'The service is temporarily unavailable.'}
              </p>
            </div>

            <div className="card-actions card-actions-single">
              <GlassButton
                variant="primary"
                className="btn"
                onClick={handleRetryConnect}
                disabled={retryCountdown > 0}
              >
                Try Again
              </GlassButton>
            </div>
          </GlassCard>
        ) : null}
      </div>
    </main>
  );
}
