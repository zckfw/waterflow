import { useCallback, useEffect, useRef, useState } from 'react';
import type { ControllerUiState } from '../services/controllerSession';
import { ControllerTransport } from '../services/controllerSession';

let sharedController: ControllerTransport | null = null;
let sharedCtrlDisposeTimer: number | null = null;

function acquireController(
  onState: (state: ControllerUiState) => void,
): { controller: ControllerTransport; isNew: boolean } {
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
    <main className="viewport viewport-centered">
      {uiState.kind === 'missing_invite' ? (
        <p className="status-text" role="status" aria-live="polite">
          leia o QR no computador
        </p>
      ) : null}

      {uiState.kind === 'connecting' ? null : null}

      {uiState.kind === 'pairing' ? (
        <section className="action-group" aria-live="polite">
          <p className="pair-code" aria-label="Código de conferência">
            {uiState.code}
          </p>
          {uiState.notice ? <p className="status-text">{uiState.notice}</p> : null}
          {!uiState.motionEnabled ? (
            <button type="button" className="btn btn-primary" onClick={handleActivateMotion}>
              ativar movimento
            </button>
          ) : (
            <p className="status-text">aguardando confirmação no computador</p>
          )}
        </section>
      ) : null}

      {uiState.kind === 'needs_motion' ? (
        <section className="action-group" aria-live="polite">
          {uiState.notice ? <p className="status-text">{uiState.notice}</p> : null}
          <button type="button" className="btn btn-primary" onClick={handleActivateMotion}>
            ativar movimento
          </button>
        </section>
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
            <button type="button" className="btn" onClick={handleDisconnect}>
              desconectar
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'active' ? (
        <section className="action-group" aria-live="polite">
          {uiState.turnWarningSec !== null ? (
            <p className="status-text">
              turno de retransmissão encerra em {uiState.turnWarningSec}s
            </p>
          ) : null}
          {uiState.notice ? <p className="status-text">{uiState.notice}</p> : null}
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={handleRecalibrate}>
              recalibrar
            </button>
            <button type="button" className="btn" onClick={handleDisconnect}>
              desconectar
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
            <button type="button" className="btn" onClick={handleDisconnect}>
              desconectar
            </button>
          </div>
        </section>
      ) : null}

      {uiState.kind === 'invite_expired' ? (
        <p className="status-text" role="status" aria-live="polite">
          convite expirado — leia um novo QR no computador
        </p>
      ) : null}

      {uiState.kind === 'ended' ? (
        <p className="status-text" role="status" aria-live="polite">
          {uiState.message}
        </p>
      ) : null}

      {uiState.kind === 'unavailable' ? (
        <p className="status-text" role="status" aria-live="polite">
          não foi possível conectar
        </p>
      ) : null}
    </main>
  );
}
