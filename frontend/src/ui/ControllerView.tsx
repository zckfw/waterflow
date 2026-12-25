import { useCallback, useEffect, useRef, useState } from 'react';
import type { ControllerUiState } from '../services/controllerSession';
import { ControllerTransport } from '../services/controllerSession';

let sharedController: ControllerTransport | null = null;
let sharedCtrlDisposeTimer: number | null = null;

// Evita duplicar sessão ou listeners quando o React StrictMode remonta sincronamente.
function acquireController(onState: (state: ControllerUiState) => void): {
  controller: ControllerTransport;
  isNew: boolean;
} {
  if (sharedCtrlDisposeTimer !== null) {
    window.clearTimeout(sharedCtrlDisposeTimer);
    sharedCtrlDisposeTimer = null;
  }
  if (sharedController) {
    sharedController.setOnState(onState);
    return { controller: sharedController, isNew: false };
  }
  const created = new ControllerTransport(onState);
  sharedController = created;
  return { controller: created, isNew: true };
}

function releaseController(instance: ControllerTransport): void {
  if (sharedController !== instance) {
    return;
  }
  if (sharedCtrlDisposeTimer !== null) {
    window.clearTimeout(sharedCtrlDisposeTimer);
  }
  sharedCtrlDisposeTimer = window.setTimeout(() => {
    sharedCtrlDisposeTimer = null;
    if (sharedController === instance) {
      sharedController = null;
      instance.dispose();
    }
  }, 50);
}

export function ControllerView() {
  const [uiState, setUiState] = useState<ControllerUiState>({ kind: 'connecting' });
  const ctrlRef = useRef<ControllerTransport | null>(null);

  useEffect(() => {
    const { controller, isNew } = acquireController(setUiState);
    ctrlRef.current = controller;

    const handlePageHide = (): void => {
      if (sharedCtrlDisposeTimer !== null) {
        window.clearTimeout(sharedCtrlDisposeTimer);
        sharedCtrlDisposeTimer = null;
      }
      if (sharedController === controller) {
        sharedController = null;
      }
      controller.dispose();
    };

    window.addEventListener('pagehide', handlePageHide);
    if (isNew) {
      controller.start();
    }

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      releaseController(controller);
    };
  }, []);

  const handleActivateMotion = useCallback(() => {
    void ctrlRef.current?.activateMotionFromGesture();
  }, []);

  const handleRecalibrate = useCallback(() => {
    ctrlRef.current?.recalibrate();
  }, []);

  const handleDisconnect = useCallback(() => {
    ctrlRef.current?.disconnect();
  }, []);

  const handleLeaveQueue = useCallback(() => {
    ctrlRef.current?.leaveQueue();
  }, []);

  const handleRejoinQueue = useCallback(() => {
    ctrlRef.current?.rejoinQueue();
  }, []);

  return (
    <main className="viewport">
      {uiState.kind === 'missing_invite' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="brand-title">waterflow</h1>
            <p className="lead-copy">Scan the QR code on your computer to start.</p>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'pairing' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Confirm on computer</h1>
            <p className="lead-copy">Match this code and accept the connection.</p>
          </div>
          <output className="pair-code" aria-label="Verification code">
            {uiState.code}
          </output>
          {uiState.notice ? <p className="notice-copy">{uiState.notice}</p> : null}
          {!uiState.motionEnabled ? (
            <button type="button" className="btn btn-primary" onClick={handleActivateMotion}>
              enable motion
            </button>
          ) : (
            <p className="hint-copy">Motion ready · waiting for computer confirmation</p>
          )}
        </section>
      ) : null}

      {uiState.kind === 'needs_motion' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Enable motion</h1>
            <p className="lead-copy">Allow motion sensor access to control the 3D phone.</p>
          </div>
          {uiState.notice ? <p className="notice-copy">{uiState.notice}</p> : null}
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleActivateMotion}>
              enable motion
            </button>
            <button type="button" className="btn" onClick={handleDisconnect}>
              disconnect
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'linking' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Connecting…</h1>
            <p className="lead-copy">Opening the live motion link with your computer.</p>
          </div>
          <button type="button" className="btn" onClick={handleDisconnect}>
            disconnect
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
            <p className="lead-copy">Try again in a moment or disconnect.</p>
          </div>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRejoinQueue}>
              try again
            </button>
            <button type="button" className="btn" onClick={handleDisconnect}>
              disconnect
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'active' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="brand-title">waterflow</h1>
            <p className="lead-copy">Tilt your iPhone to rotate the 3D phone.</p>
          </div>
          {uiState.turnWarningSec !== null ? (
            <p className="notice-copy">Relay turn ends in {uiState.turnWarningSec}s</p>
          ) : null}
          {uiState.notice ? <p className="notice-copy">{uiState.notice}</p> : null}
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRecalibrate}>
              recalibrate
            </button>
            <button type="button" className="btn" onClick={handleDisconnect}>
              disconnect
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
            <button type="button" className="btn" onClick={handleDisconnect}>
              disconnect
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'invite_expired' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Invite expired</h1>
            <p className="lead-copy">Scan a new QR code on your computer.</p>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'ended' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">{uiState.message}</h1>
            <p className="lead-copy">Scan a new QR code on your computer to reconnect.</p>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'unavailable' ? (
        <section className="panel-stack" aria-live="polite">
          <div className="copy-block">
            <h1 className="state-heading">Could not connect</h1>
            <p className="lead-copy">Check your connection and scan a fresh QR on your computer.</p>
          </div>
        </section>
      ) : null}
    </main>
  );
}
