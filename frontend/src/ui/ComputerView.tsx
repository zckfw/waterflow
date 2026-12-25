import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostUiState } from '../services/hostSession';
import { HostTransport } from '../services/hostSession';
import { Phone3DAnimator } from '../services/phone3d';
import type { Quaternion } from '../core/protocol';
import { IDENTITY_QUAT } from '../core/quaternion';
import { PhoneBox3D } from './PhoneBox3D';
import { QrCodeSvg } from './QrCodeSvg';

let sharedHost: HostTransport | null = null;
let sharedDisposeTimer: number | null = null;

function acquireHost(
  callbacks: ConstructorParameters<typeof HostTransport>[0],
): { host: HostTransport; isNew: boolean } {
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

  const handleReject = useCallback(() => {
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

  if (uiState.kind === 'awaiting_pair') {
    return (
      <main className="viewport viewport-qr">
        <QrCodeSvg value={uiState.inviteUrl} />
      </main>
    );
  }

  if (uiState.kind === 'active' && animatorRef.current) {
    return (
      <main className="viewport viewport-stage">
        <PhoneBox3D animator={animatorRef.current} initialPose={initialPoseRef.current} />
        {uiState.turnWarningSec !== null ? (
          <p className="ephemeral-notice" role="status" aria-live="polite">
            turno de retransmissão encerra em {uiState.turnWarningSec}s
          </p>
        ) : null}
      </main>
    );
  }

  return (
    <main className="viewport viewport-centered">
      {uiState.kind === 'loading' ? null : null}

      {uiState.kind === 'confirming_pair' ? (
        <section className="action-group" aria-live="polite">
          <p className="pair-code" aria-label="Código de conferência">
            {uiState.code}
          </p>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleAccept}>
              aceitar
            </button>
            <button type="button" className="btn" onClick={handleReject}>
              recusar
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'paired_waiting_pose' ? (
        <p className="status-text" role="status" aria-live="polite">
          aguardando movimento do iPhone
        </p>
      ) : null}

      {uiState.kind === 'queued' ? (
        <section className="action-group" aria-live="polite">
          <p className="status-text">posição na fila: {uiState.position}</p>
          <button type="button" className="btn" onClick={handleLeaveQueue}>
            sair
          </button>
        </section>
      ) : null}

      {uiState.kind === 'relay_full' ? (
        <section className="action-group" aria-live="polite">
          <p className="status-text">fila de retransmissão cheia</p>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRejoinQueue}>
              tentar novamente
            </button>
            <button type="button" className="btn" onClick={handleRenewQr}>
              gerar novo QR
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'turn_ended' ? (
        <section className="action-group" aria-live="polite">
          <p className="status-text">turno de retransmissão encerrado</p>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRejoinQueue}>
              voltar ao fim da fila
            </button>
            <button type="button" className="btn" onClick={handleRenewQr}>
              gerar novo QR
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'invite_expired' ? (
        <section className="action-group" aria-live="polite">
          <p className="status-text">convite expirado</p>
          <button type="button" className="btn btn-primary" onClick={handleRenewQr}>
            gerar novo QR
          </button>
        </section>
      ) : null}

      {uiState.kind === 'session_ended' ? (
        <section className="action-group" aria-live="polite">
          <p className="status-text">sessão encerrada</p>
          <button type="button" className="btn btn-primary" onClick={handleRenewQr}>
            gerar novo QR
          </button>
        </section>
      ) : null}

      {uiState.kind === 'unavailable' ? (
        <section className="action-group" aria-live="polite">
          <p className="status-text">
            {retryCountdown > 0
              ? `não foi possível conectar — aguarde ${retryCountdown}s`
              : 'não foi possível conectar'}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleRetryConnect}
            disabled={retryCountdown > 0}
          >
            tentar novamente
          </button>
        </section>
      ) : null}
    </main>
  );
}
