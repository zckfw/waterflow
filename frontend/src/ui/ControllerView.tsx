import { useCallback, useEffect, useRef, useState } from 'react';
import motionEmblem from '../assets/motion-emblem.png';
import type { ParsedInvite } from '../core/protocol';
import { parseInviteFragment } from '../core/protocol';
import { GlassButton, GlassCard } from '../lib/liquid-glass';
import type { ControllerUiState } from '../services/controllerSession';
import { ControllerTransport } from '../services/controllerSession';
import { CountdownRing } from './CountdownRing';
import { QrCameraScanner } from './QrCameraScanner';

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

// Formata "482 917" em dois blocos de 3 dígitos com espaçamento no padrão Apple.
function splitVerificationCode(code: string): [string, string] {
  const digits = code.replace(/\D/g, '');
  if (digits.length === 6) {
    return [`${digits[0]} ${digits[1]} ${digits[2]}`, `${digits[3]} ${digits[4]} ${digits[5]}`];
  }
  return [code, ''];
}

export function ControllerView() {
  const [uiState, setUiState] = useState<ControllerUiState>({ kind: 'connecting' });
  const [scannerOpen, setScannerOpen] = useState<boolean>(false);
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

    const handleHashChange = (): void => {
      if (!window.location.hash) {
        return;
      }
      const parsed = parseInviteFragment(window.location.hash);
      window.history.replaceState(null, '', '/c');
      if (parsed) {
        setScannerOpen(false);
        controller.startWithInvite(parsed);
      }
    };

    const handlePageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) {
        setScannerOpen(false);
        controller.returnToStart();
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('hashchange', handleHashChange);
    if (isNew) {
      controller.start();
    }

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('hashchange', handleHashChange);
      releaseController(controller);
    };
  }, []);

  const handleOpenScanner = useCallback(() => {
    setScannerOpen(true);
  }, []);

  const handleCloseScanner = useCallback(() => {
    setScannerOpen(false);
  }, []);

  const handleQrScanned = useCallback((invite: ParsedInvite) => {
    setScannerOpen(false);
    ctrlRef.current?.startWithInvite(invite);
  }, []);

  const handleDeclinePairing = useCallback(() => {
    ctrlRef.current?.declinePairing();
  }, []);

  const handleDismissCode = useCallback(() => {
    ctrlRef.current?.dismissCodeCard();
  }, []);

  const handleShowCode = useCallback(() => {
    ctrlRef.current?.showCodeCard();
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

  const handleReturnToStart = useCallback(() => {
    ctrlRef.current?.returnToStart();
  }, []);

  return (
    <main className="viewport">
      {scannerOpen ? (
        <QrCameraScanner onScan={handleQrScanned} onCancel={handleCloseScanner} />
      ) : null}

      {uiState.kind === 'missing_invite' ? (
        <section className="scan-start" aria-live="polite">
          <GlassButton
            variant="secondary"
            radius={26}
            className="scan-square-btn"
            onClick={handleOpenScanner}
            aria-label="Open camera to scan QR code"
          >
            <svg
              width="52"
              height="52"
              viewBox="0 0 52 52"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M12 4H8a4 4 0 0 0-4 4v4M40 4h4a4 4 0 0 1 4 4v4M12 48H8a4 4 0 0 1-4-4v-4M40 48h4a4 4 0 0 0 4-4v-4"
                stroke="#007aff"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <rect
                x="13"
                y="13"
                width="10"
                height="10"
                rx="2"
                stroke="#ffffff"
                strokeWidth="2.5"
              />
              <rect
                x="29"
                y="13"
                width="10"
                height="10"
                rx="2"
                stroke="#ffffff"
                strokeWidth="2.5"
              />
              <rect
                x="13"
                y="29"
                width="10"
                height="10"
                rx="2"
                stroke="#ffffff"
                strokeWidth="2.5"
              />
              <rect x="29" y="29" width="4" height="4" rx="1" fill="#ffffff" />
              <rect x="36" y="29" width="4" height="4" rx="1" fill="#ffffff" />
              <rect x="29" y="36" width="4" height="4" rx="1" fill="#ffffff" />
              <rect x="36" y="36" width="4" height="4" rx="1" fill="#ffffff" />
            </svg>
          </GlassButton>

          <div className="card-header">
            <h1 className="card-title">Scan QR Code</h1>
            <p className="card-body">Tap to scan the QR code on your computer.</p>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'connecting' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Connecting</h1>
            <p className="card-body">Preparing secure pairing…</p>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'verification_code' && !uiState.dismissed ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Verification Code</h1>
            <p className="card-body">Enter this verification code on your computer to pair.</p>
          </div>

          {(() => {
            const [first, second] = splitVerificationCode(uiState.code);
            return (
              <output className="apple-code" aria-label={`Verification code ${uiState.code}`}>
                <span>{first}</span>
                {second ? <span className="apple-code-gap">{second}</span> : null}
              </output>
            );
          })()}

          <p className="card-footnote">Do not share this code with anyone.</p>

          <div className="card-actions card-actions-single">
            <GlassButton variant="primary" className="btn" onClick={handleDismissCode}>
              OK
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'verification_code' && uiState.dismissed ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Waiting for Computer</h1>
            <p className="card-body">
              Enter the verification code on your computer to finish pairing.
            </p>
          </div>

          <div className="card-actions">
            <GlassButton variant="secondary" className="btn" onClick={handleDeclinePairing}>
              Cancel
            </GlassButton>
            <GlassButton variant="primary" className="btn" onClick={handleShowCode}>
              Show Code
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'needs_motion' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Motion Control Requested</h1>
            <p className="card-body">
              Your iPhone is being used to control the 3D model on your computer.
            </p>
          </div>

          <div className="emblem-frame">
            <img
              src={motionEmblem}
              alt=""
              width="144"
              height="144"
              className="emblem-img"
              decoding="async"
            />
          </div>

          {uiState.notice ? (
            <output className="card-feedback card-feedback-error">{uiState.notice}</output>
          ) : null}

          <div className="card-actions">
            <GlassButton variant="secondary" className="btn" onClick={handleDisconnect}>
              Do Not Allow
            </GlassButton>
            <GlassButton variant="primary" className="btn" onClick={handleActivateMotion}>
              Allow
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'linking' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Connecting</h1>
            <p className="card-body">Opening the motion link with your computer…</p>
          </div>

          <div className="card-actions card-actions-single">
            <GlassButton variant="secondary" className="btn" onClick={handleDisconnect}>
              Disconnect
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'queued' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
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
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Relay Queue Full</h1>
            <p className="card-body">Try again in a moment or disconnect.</p>
          </div>

          <div className="card-actions">
            <GlassButton variant="secondary" className="btn" onClick={handleDisconnect}>
              Disconnect
            </GlassButton>
            <GlassButton variant="primary" className="btn" onClick={handleRejoinQueue}>
              Try Again
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'active' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Motion Active</h1>
            <p className="card-body">Tilt your iPhone to control movement.</p>
          </div>

          {uiState.turnWarningSec !== null ? (
            <output className="card-feedback">Relay turn ends in {uiState.turnWarningSec}s</output>
          ) : null}
          {uiState.notice ? <output className="card-feedback">{uiState.notice}</output> : null}

          <div className="card-actions">
            <GlassButton variant="secondary" className="btn" onClick={handleDisconnect}>
              Disconnect
            </GlassButton>
            <GlassButton variant="primary" className="btn" onClick={handleRecalibrate}>
              Recalibrate
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'turn_ended' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Relay Turn Ended</h1>
            <p className="card-body">
              {uiState.reason === 'session_limit'
                ? 'The maximum relay session duration was reached.'
                : 'Another session is waiting in the relay queue.'}
            </p>
          </div>

          <div className="card-actions">
            <GlassButton variant="secondary" className="btn" onClick={handleDisconnect}>
              Disconnect
            </GlassButton>
            <GlassButton variant="primary" className="btn" onClick={handleRejoinQueue}>
              Rejoin Queue
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'invite_expired' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Invite Expired</h1>
            <p className="card-body">Scan a new QR code on your computer.</p>
          </div>

          <div className="card-actions card-actions-single">
            <GlassButton variant="primary" className="btn" onClick={handleOpenScanner}>
              Scan New QR
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}

      {uiState.kind === 'ended' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <h1 className="card-title">{uiState.title}</h1>
          <CountdownRing seconds={3} onComplete={handleReturnToStart} />
          <p className="card-body">Returning to scanner</p>
        </GlassCard>
      ) : null}

      {uiState.kind === 'unavailable' ? (
        <GlassCard className="apple-card apple-card-mobile" aria-live="polite">
          <div className="card-header">
            <h1 className="card-title">Could Not Connect</h1>
            <p className="card-body">Check your connection and scan a fresh QR code.</p>
          </div>

          <div className="card-actions card-actions-single">
            <GlassButton variant="primary" className="btn" onClick={handleOpenScanner}>
              Scan New QR
            </GlassButton>
          </div>
        </GlassCard>
      ) : null}
    </main>
  );
}
