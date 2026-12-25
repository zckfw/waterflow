import { useCallback, useEffect, useRef, useState } from 'react';
import type { Quaternion } from '../core/protocol';
import { IDENTITY_QUAT } from '../core/quaternion';
import type { HostUiState } from '../services/hostSession';
import { HostTransport } from '../services/hostSession';
import { Phone3DAnimator } from '../services/phone3d';
import { PhoneBox3D } from './PhoneBox3D';
import { QrCodeSvg } from './QrCodeSvg';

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

  const animatorRef = useRef<Phone3DAnimator | null>(null);
  if (!animatorRef.current) {
    animatorRef.current = new Phone3DAnimator();
  }
  const initialPoseRef = useRef<Quaternion>(IDENTITY_QUAT);
  const hostRef = useRef<HostTransport | null>(null);

  useEffect(() => {
    const animator = animatorRef.current;
    if (!animator) {
      return;
    }

    const { host, isNew } = acquireHost({
      onState: (next) => {
        setUiState(next);
        if (next.kind === 'unavailable' && next.retryAfterSec) {
          setRetryCountdown(next.retryAfterSec);
        } else {
          setRetryCountdown(0);
        }
        if (next.kind !== 'active') {
          animator.stop();
        }
      },
      onFirstPose: (pose) => {
        initialPoseRef.current = pose;
      },
      onPose: (pose) => {
        animator.setTarget(pose);
      },
      onFreeze: () => {
        animator.freeze();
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
      animator.stop();
      host.dispose();
    };

    window.addEventListener('pagehide', handlePageHide);
    if (isNew) {
      void host.start();
    }

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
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

  const handleAccept = useCallback(() => {
    hostRef.current?.decidePair(true);
  }, []);

  const handleDecline = useCallback(() => {
    hostRef.current?.decidePair(false);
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

  if (uiState.kind === 'active' && animatorRef.current) {
    return (
      <main className="viewport viewport-stage">
        <PhoneBox3D animator={animatorRef.current} initialPose={initialPoseRef.current} />
        {uiState.turnWarningSec !== null ? (
          <output className="ephemeral-notice" aria-live="polite">
            Relay turn ends in {uiState.turnWarningSec}s
          </output>
        ) : null}
      </main>
    );
  }

  return (
    <main className="viewport">
      {uiState.kind === 'awaiting_pair' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="brand-title">waterflow</h1>
            <p className="lead-copy">
              Scan the QR code with your iPhone camera to control the 3D phone.
            </p>
          </div>
          <QrCodeSvg value={uiState.inviteUrl} />
          <p className="hint-copy">Single-use invite · expires in 2 minutes</p>
        </section>
      ) : null}

      {uiState.kind === 'confirming_pair' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Confirm pairing</h1>
            <p className="lead-copy">Check that this code matches the one on your iPhone.</p>
          </div>
          <output className="pair-code" aria-label="Verification code">
            {uiState.code}
          </output>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleAccept}>
              accept
            </button>
            <button type="button" className="btn" onClick={handleDecline}>
              decline
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'paired_waiting_pose' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Waiting for movement</h1>
            <p className="lead-copy">Tap enable motion on your iPhone and tilt it to start.</p>
          </div>
          <button type="button" className="btn btn-quiet" onClick={handleRenewQr}>
            cancel and generate new QR
          </button>
        </section>
      ) : null}

      {uiState.kind === 'queued' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Queue position: {uiState.position}</h1>
            <p className="lead-copy">Waiting for a relay slot to open.</p>
          </div>
          <button type="button" className="btn" onClick={handleLeaveQueue}>
            leave
          </button>
        </section>
      ) : null}

      {uiState.kind === 'relay_full' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Relay queue is full</h1>
            <p className="lead-copy">Try again in a moment or start a new invite.</p>
          </div>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRejoinQueue}>
              try again
            </button>
            <button type="button" className="btn" onClick={handleRenewQr}>
              generate new QR
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'turn_ended' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Relay turn ended</h1>
            <p className="lead-copy">Another session is waiting in the relay queue.</p>
          </div>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRejoinQueue}>
              rejoin queue
            </button>
            <button type="button" className="btn" onClick={handleRenewQr}>
              generate new QR
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'invite_expired' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Invite expired</h1>
            <p className="lead-copy">Generate a fresh QR code to pair your iPhone.</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={handleRenewQr}>
            generate new QR
          </button>
        </section>
      ) : null}

      {uiState.kind === 'session_ended' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Session ended</h1>
            <p className="lead-copy">Generate a new QR code whenever you want to reconnect.</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={handleRenewQr}>
            generate new QR
          </button>
        </section>
      ) : null}

      {uiState.kind === 'unavailable' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Could not connect</h1>
            <p className="lead-copy">
              {retryCountdown > 0
                ? `Too many requests. Wait ${retryCountdown}s before trying again.`
                : 'The service is temporarily unavailable.'}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleRetryConnect}
            disabled={retryCountdown > 0}
          >
            try again
          </button>
        </section>
      ) : null}
    </main>
  );
}
