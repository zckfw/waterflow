import type {
  CreateRoomResponse,
  Quaternion,
  RenewInviteResponse,
  RouteMode,
  ServerMessage,
} from '../core/protocol';
import { decodePosePacket, parseServerMessage } from '../core/protocol';
import {
  backoffDelayMs,
  buildWsUrl,
  DC_CLOSE_FALLBACK_DELAY_MS,
  DC_SILENCE_CHECK_MS,
  DIRECT_FALLBACK_TIMEOUT_MS,
  DISCONNECTED_GRACE_MS,
  decodeDcTriggerFrame,
  isDcByeFrame,
  MAX_TRANSIENT_RETRIES,
  parseRetryAfterSeconds,
  RTC_CONFIG,
  sendControlJson,
  WS_PING_INTERVAL_MS,
} from './transport';

const DEFAULT_INVITE_DURATION_MS = 120_000;
const RESEND_COOLDOWN_MS = 1_500;

export type HostUiState =
  | { kind: 'loading' }
  | {
      kind: 'awaiting_pair';
      inviteUrl: string;
      inviteExpiresAtMs: number;
      inviteDurationMs: number;
    }
  | {
      kind: 'confirming_pair';
      error: string | null;
      statusNotice: string | null;
      resetSeq: number;
      submitting: boolean;
      resendDisabled: boolean;
    }
  | { kind: 'paired_waiting_pose' }
  | { kind: 'queued'; position: number }
  | { kind: 'relay_full' }
  | { kind: 'active'; turnWarningSec: number | null }
  | { kind: 'turn_ended'; reason: 'queue_turn' | 'session_limit' }
  | { kind: 'invite_expired' }
  | { kind: 'session_ended'; title: string }
  | { kind: 'unavailable'; retryAfterSec: number | null };

export interface HostTransportCallbacks {
  onState: (state: HostUiState) => void;
  onFirstPose: (pose: Quaternion) => void;
  onPose: (pose: Quaternion) => void;
  onTrigger?: (pressed: boolean) => void;
  onFreeze: () => void;
}

export class HostTransport {
  private callbacks: HostTransportCallbacks;
  private currentState: HostUiState = { kind: 'loading' };
  private disposed = false;

  private roomId: string | null = null;
  private hostSecret: string | null = null;
  private inviteSecret: string | null = null;
  private inviteExpiresAtMs = 0;
  private inviteDurationMs = DEFAULT_INVITE_DURATION_MS;
  private localInviteTimerId: number | null = null;
  private roomOpGen = 0;
  private renewInFlight = false;
  private sessionGen = 0;

  private ws: WebSocket | null = null;
  private wsPingTimerId: number | null = null;
  private wsReconnectTimerId: number | null = null;
  private wsReconnectAttempt = 0;
  private lastWsPongAt = 0;
  private resendCooldownTimerId: number | null = null;
  private resendLimitHit = false;

  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private pendingRemoteIce: RTCIceCandidateInit[] = [];
  private remoteDescriptionSet = false;
  private directFallbackTimerId: number | null = null;
  private disconnectGraceTimerId: number | null = null;
  private dcCloseDelayTimerId: number | null = null;
  private dcWatchdogTimerId: number | null = null;
  private lastDirectTrafficAt = 0;

  private paired = false;
  private activeRoute: RouteMode = 'none';
  private activeRouteGen = 0;
  private lastSeq: number | null = null;
  private hasFirstPose = false;
  private turnWarningSec: number | null = null;
  private relayRequested = false;
  private wantsRelay = false;
  private remoteTriggerPressed = false;

  constructor(callbacks: HostTransportCallbacks) {
    this.callbacks = callbacks;
  }

  setCallbacks(callbacks: HostTransportCallbacks): void {
    this.callbacks = callbacks;
    this.callbacks.onState(this.currentState);
  }

  private emitState(state: HostUiState): void {
    this.currentState = state;
    this.callbacks.onState(state);
  }

  async start(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.emitState({ kind: 'loading' });
    await this.createRoomOnce();
  }

  async renewInvite(): Promise<void> {
    if (this.disposed || this.renewInFlight) {
      return;
    }
    this.renewInFlight = true;
    const opGen = ++this.roomOpGen;

    this.resetSessionTransport();
    this.clearLocalInviteTimer();
    this.clearResendCooldownTimer();
    this.resendLimitHit = false;

    if (!this.roomId || !this.hostSecret) {
      this.renewInFlight = false;
      this.emitState({ kind: 'loading' });
      await this.createRoomOnce();
      return;
    }

    try {
      // O POST /renew já invalida a sessão anterior no servidor de forma atômica.
      const resp = await fetch(`/api/rooms/${encodeURIComponent(this.roomId)}/renew`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host_secret: this.hostSecret }),
        cache: 'no-store',
      });

      if (this.disposed || opGen !== this.roomOpGen) {
        return;
      }

      if (resp.status === 429) {
        this.emitState({
          kind: 'unavailable',
          retryAfterSec: parseRetryAfterSeconds(resp),
        });
        return;
      }

      if (resp.status === 410 || resp.status === 404) {
        this.renewInFlight = false;
        this.emitState({ kind: 'loading' });
        await this.createRoomOnce();
        return;
      }

      if (!resp.ok) {
        this.emitState({ kind: 'unavailable', retryAfterSec: null });
        return;
      }

      const data = (await resp.json()) as RenewInviteResponse;
      if (this.disposed || opGen !== this.roomOpGen) {
        return;
      }
      this.inviteSecret = data.invite_secret;
      this.inviteDurationMs =
        data.invite_expires_in_ms > 0 ? data.invite_expires_in_ms : DEFAULT_INVITE_DURATION_MS;
      this.inviteExpiresAtMs = Date.now() + this.inviteDurationMs;

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.emitAwaitingPair();
      } else {
        this.openWebSocket();
      }
    } catch {
      if (!this.disposed && opGen === this.roomOpGen) {
        this.emitState({ kind: 'unavailable', retryAfterSec: null });
      }
    } finally {
      if (opGen === this.roomOpGen) {
        this.renewInFlight = false;
      }
    }
  }

  verifyPairCode(code: string): void {
    if (this.disposed || this.currentState.kind !== 'confirming_pair') {
      return;
    }
    this.emitState({
      ...this.currentState,
      error: null,
      submitting: true,
    });
    if (!sendControlJson(this.ws, { type: 'pair_verify', code })) {
      this.emitState({
        ...this.currentState,
        error: 'Connection interrupted. Try again.',
        submitting: false,
      });
    }
  }

  resendPairCode(): void {
    if (
      this.disposed ||
      this.currentState.kind !== 'confirming_pair' ||
      this.currentState.resendDisabled ||
      this.resendLimitHit
    ) {
      return;
    }
    const prev = this.currentState;
    this.emitState({
      ...prev,
      error: null,
      statusNotice: 'Sending a new code…',
      resendDisabled: true,
    });
    if (!sendControlJson(this.ws, { type: 'pair_resend' })) {
      this.emitState({
        ...prev,
        error: 'Connection interrupted. Try again.',
        statusNotice: null,
        resendDisabled: false,
      });
    }
  }

  cancelPair(): void {
    if (this.disposed) {
      return;
    }
    if (!sendControlJson(this.ws, { type: 'pair_cancel' })) {
      this.endToPairing('Pairing Cancelled');
    }
  }

  leaveQueue(): void {
    if (this.disposed) {
      return;
    }
    if (!sendControlJson(this.ws, { type: 'relay_leave' })) {
      this.endToPairing('Session Ended');
    }
  }

  rejoinQueue(): void {
    if (this.disposed) {
      return;
    }
    this.wantsRelay = true;
    this.relayRequested = true;
    if (!sendControlJson(this.ws, { type: 'relay_request' })) {
      this.relayRequested = false;
      this.scheduleWsReconnect();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.roomOpGen += 1;
    if (this.paired) {
      sendControlJson(this.ws, { type: 'disconnect' });
    }
    this.clearLocalInviteTimer();
    this.clearResendCooldownTimer();
    this.resetSessionTransport();
    this.closeWebSocket();
    this.roomId = null;
    this.hostSecret = null;
    this.inviteSecret = null;
  }

  private async createRoomOnce(): Promise<void> {
    const opGen = ++this.roomOpGen;
    this.closeWebSocket();
    this.resetSessionTransport();
    this.clearLocalInviteTimer();
    this.clearResendCooldownTimer();
    this.resendLimitHit = false;

    try {
      const resp = await fetch('/api/rooms', {
        method: 'POST',
        cache: 'no-store',
      });

      if (this.disposed || opGen !== this.roomOpGen) {
        return;
      }

      if (resp.status === 429) {
        this.emitState({
          kind: 'unavailable',
          retryAfterSec: parseRetryAfterSeconds(resp),
        });
        return;
      }

      if (!resp.ok) {
        this.emitState({ kind: 'unavailable', retryAfterSec: null });
        return;
      }

      const data = (await resp.json()) as CreateRoomResponse;
      if (this.disposed || opGen !== this.roomOpGen) {
        return;
      }

      this.roomId = data.room_id;
      this.hostSecret = data.host_secret;
      this.inviteSecret = data.invite_secret;
      this.inviteDurationMs =
        data.invite_expires_in_ms > 0 ? data.invite_expires_in_ms : DEFAULT_INVITE_DURATION_MS;
      this.inviteExpiresAtMs = Date.now() + this.inviteDurationMs;
      this.wsReconnectAttempt = 0;
      this.openWebSocket();
    } catch {
      if (!this.disposed && opGen === this.roomOpGen) {
        this.emitState({ kind: 'unavailable', retryAfterSec: null });
      }
    }
  }

  private openWebSocket(): void {
    if (this.disposed || !this.roomId || !this.hostSecret) {
      return;
    }
    this.closeWebSocket();

    const ws = new WebSocket(buildWsUrl(this.roomId));
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', this.handleWsOpen);
    ws.addEventListener('message', this.handleWsMessage);
    ws.addEventListener('close', this.handleWsClose);
    ws.addEventListener('error', this.handleWsError);
    this.ws = ws;
  }

  private closeWebSocket(): void {
    this.clearWsTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.removeEventListener('open', this.handleWsOpen);
      ws.removeEventListener('message', this.handleWsMessage);
      ws.removeEventListener('close', this.handleWsClose);
      ws.removeEventListener('error', this.handleWsError);
      try {
        ws.close(1000, 'cleanup');
      } catch {
        // Ignora erro de fechamento durante limpeza.
      }
    }
  }

  private clearWsTimers(): void {
    if (this.wsPingTimerId !== null) {
      window.clearInterval(this.wsPingTimerId);
      this.wsPingTimerId = null;
    }
    if (this.wsReconnectTimerId !== null) {
      window.clearTimeout(this.wsReconnectTimerId);
      this.wsReconnectTimerId = null;
    }
  }

  private clearLocalInviteTimer(): void {
    if (this.localInviteTimerId !== null) {
      window.clearTimeout(this.localInviteTimerId);
      this.localInviteTimerId = null;
    }
  }

  private clearResendCooldownTimer(): void {
    if (this.resendCooldownTimerId !== null) {
      window.clearTimeout(this.resendCooldownTimerId);
      this.resendCooldownTimerId = null;
    }
  }

  private readonly handleWsOpen = (): void => {
    if (this.disposed || !this.hostSecret) {
      return;
    }
    this.lastWsPongAt = performance.now();
    sendControlJson(this.ws, {
      type: 'auth_host',
      host_secret: this.hostSecret,
    });
    this.wsPingTimerId = window.setInterval(this.handleWsPing, WS_PING_INTERVAL_MS);
  };

  private readonly handleWsPing = (): void => {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send('ping');
      } catch {
        // Fechamento tratado pelo listener de close.
      }
    }
  };

  private readonly handleWsError = (): void => {
    // O evento close decide recuperação ou encerramento.
  };

  private readonly handleWsClose = (): void => {
    this.clearWsTimers();
    this.ws = null;
    if (this.disposed) {
      return;
    }

    const directHealthy = this.dc !== null && this.dc.readyState === 'open';
    if (!this.paired && !directHealthy) {
      if (this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES && this.roomId && this.hostSecret) {
        this.scheduleWsReconnect();
      } else {
        this.emitState({ kind: 'unavailable', retryAfterSec: null });
      }
      return;
    }

    // Preserva a sessão WebRTC direta se apenas a sinalização cair.
    if (this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES) {
      if (this.activeRoute === 'relay') {
        this.callbacks.onFreeze();
      }
      this.scheduleWsReconnect();
    } else if (!directHealthy) {
      this.endToPairing('Session Ended');
    }
  };

  private scheduleWsReconnect(): void {
    // Centraliza em um único timer para evitar agendamentos duplicados.
    if (this.disposed || this.wsReconnectTimerId !== null) {
      return;
    }
    if (this.wsReconnectAttempt >= MAX_TRANSIENT_RETRIES) {
      return;
    }
    this.wsReconnectAttempt += 1;
    const delay = backoffDelayMs(this.wsReconnectAttempt);
    this.wsReconnectTimerId = window.setTimeout(this.handleWsReconnectTimer, delay);
  }

  private readonly handleWsReconnectTimer = (): void => {
    this.wsReconnectTimerId = null;
    if (!this.disposed) {
      this.openWebSocket();
    }
  };

  private readonly handleWsMessage = (event: MessageEvent): void => {
    if (this.disposed) {
      return;
    }

    if (event.data instanceof ArrayBuffer) {
      if (this.activeRoute === 'relay') {
        this.handleIncomingPoseBuffer(event.data);
      }
      return;
    }

    if (typeof event.data !== 'string') {
      return;
    }
    if (event.data === 'pong') {
      this.lastWsPongAt = performance.now();
      return;
    }

    const msg = parseServerMessage(event.data);
    if (!msg) {
      return;
    }
    this.handleServerMessage(msg);
  };

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'host_ready': {
        this.wsReconnectAttempt = 0;
        if (msg.paired) {
          this.paired = true;
          this.activeRoute = msg.route;
          this.activeRouteGen = msg.route_gen;
          if (!this.hasFirstPose) {
            this.emitState({ kind: 'paired_waiting_pose' });
          }
          // Reconcilia intenção de fallback acumulada enquanto o WSS reconectava.
          const dcOpen = this.dc !== null && this.dc.readyState === 'open';
          if (this.wantsRelay && this.activeRoute !== 'relay' && !dcOpen) {
            this.relayRequested = true;
            sendControlJson(this.ws, { type: 'relay_request' });
          } else if (dcOpen && this.activeRoute === 'direct') {
            sendControlJson(this.ws, { type: 'direct_ready' });
          }
        } else if (msg.invite_expires_in_ms > 0) {
          this.inviteDurationMs = Math.max(this.inviteDurationMs, msg.invite_expires_in_ms);
          this.inviteExpiresAtMs = Date.now() + msg.invite_expires_in_ms;
          this.emitAwaitingPair();
        } else {
          this.emitInviteExpired();
        }
        break;
      }

      case 'pair_request': {
        this.inviteSecret = null;
        this.clearLocalInviteTimer();
        this.clearResendCooldownTimer();
        this.resendLimitHit = false;
        this.emitState({
          kind: 'confirming_pair',
          error: null,
          statusNotice: null,
          resetSeq: 0,
          submitting: false,
          resendDisabled: false,
        });
        break;
      }

      case 'pair_code_invalid': {
        if (this.currentState.kind === 'confirming_pair') {
          const attempts = msg.remaining_attempts;
          this.emitState({
            kind: 'confirming_pair',
            error:
              attempts === 1
                ? 'Incorrect code. 1 attempt remaining.'
                : `Incorrect code. ${attempts} attempts remaining.`,
            statusNotice: null,
            resetSeq: this.currentState.resetSeq + 1,
            submitting: false,
            resendDisabled: this.currentState.resendDisabled,
          });
        }
        break;
      }

      case 'pair_code_resent': {
        if (this.currentState.kind === 'confirming_pair') {
          this.emitState({
            kind: 'confirming_pair',
            error: null,
            statusNotice: 'A new code was sent to your iPhone.',
            resetSeq: this.currentState.resetSeq + 1,
            submitting: false,
            resendDisabled: true,
          });
          this.clearResendCooldownTimer();
          this.resendCooldownTimerId = window.setTimeout(
            this.handleResendCooldownDone,
            RESEND_COOLDOWN_MS,
          );
        }
        break;
      }

      case 'pair_confirmed': {
        this.clearResendCooldownTimer();
        this.sessionGen += 1;
        this.paired = true;
        this.activeRoute = msg.route;
        this.activeRouteGen = msg.route_gen;
        this.lastSeq = null;
        this.hasFirstPose = false;
        this.relayRequested = false;
        this.wantsRelay = false;
        this.emitState({ kind: 'paired_waiting_pose' });
        void this.startWebRtcOffer();
        break;
      }

      case 'pair_rejected': {
        const title =
          msg.reason === 'too_many_attempts'
            ? 'Too Many Attempts'
            : msg.reason === 'expired'
              ? 'Pairing Expired'
              : 'Pairing Cancelled';
        this.endToPairing(title);
        break;
      }

      case 'invite_expired': {
        this.emitInviteExpired();
        break;
      }

      case 'signal_answer': {
        void this.applyRemoteAnswer(msg.sdp);
        break;
      }

      case 'signal_ice': {
        void this.applyRemoteIce({
          candidate: msg.candidate,
          sdpMid: msg.sdp_mid,
          sdpMLineIndex: msg.sdp_m_line_index,
        });
        break;
      }

      case 'route_change': {
        const prevRouteGen = this.activeRouteGen;
        this.activeRoute = msg.route;
        this.activeRouteGen = msg.route_gen;
        if (msg.route_gen !== prevRouteGen) {
          this.lastSeq = null;
        }
        this.turnWarningSec = null;
        this.relayRequested = false;
        this.wantsRelay = false;
        sendControlJson(this.ws, { type: 'route_ack', route_gen: msg.route_gen });

        if (msg.route === 'relay') {
          this.clearDirectFallbackTimer();
          this.clearDisconnectGraceTimer();
          this.closeWebRtc();
        }
        if (this.hasFirstPose) {
          this.emitState({ kind: 'active', turnWarningSec: null });
        } else {
          this.emitState({ kind: 'paired_waiting_pose' });
        }
        break;
      }

      case 'relay_queued': {
        this.callbacks.onFreeze();
        this.emitState({ kind: 'queued', position: msg.position });
        break;
      }

      case 'relay_full': {
        this.relayRequested = false;
        this.wantsRelay = false;
        this.callbacks.onFreeze();
        this.emitState({ kind: 'relay_full' });
        break;
      }

      case 'relay_turn_warning': {
        if (msg.remaining_ms === 0) {
          this.turnWarningSec = null;
          if (this.hasFirstPose) {
            this.emitState({ kind: 'active', turnWarningSec: null });
          }
          break;
        }
        const secs = Math.max(1, Math.ceil(msg.remaining_ms / 1000));
        this.turnWarningSec = secs;
        if (this.hasFirstPose) {
          this.emitState({ kind: 'active', turnWarningSec: secs });
        }
        break;
      }

      case 'relay_turn_ended': {
        this.activeRoute = 'none';
        this.relayRequested = false;
        this.wantsRelay = false;
        this.hasFirstPose = false;
        this.turnWarningSec = null;
        this.callbacks.onFreeze();
        this.emitState({
          kind: 'turn_ended',
          reason: msg.reason === 'session_limit' ? 'session_limit' : 'queue_turn',
        });
        break;
      }

      case 'session_ended': {
        this.endToPairing('Session Ended');
        break;
      }

      case 'trigger': {
        this.applyRemoteTrigger(msg.pressed);
        break;
      }

      case 'error': {
        if (msg.code === 'resend_limit' && this.currentState.kind === 'confirming_pair') {
          this.resendLimitHit = true;
          this.clearResendCooldownTimer();
          this.emitState({
            ...this.currentState,
            error: null,
            statusNotice: 'Code resend limit reached.',
            submitting: false,
            resendDisabled: true,
          });
        } else if (!this.paired) {
          this.emitState({ kind: 'unavailable', retryAfterSec: null });
        } else if (msg.code === 'relay_unavailable') {
          this.relayRequested = false;
          this.wantsRelay = false;
          this.emitState({ kind: 'relay_full' });
        } else {
          this.endToPairing('Session Ended');
        }
        break;
      }

      case 'pair_pending':
      case 'pair_code_refreshed':
      case 'signal_offer':
        break;
    }
  }

  private readonly handleResendCooldownDone = (): void => {
    this.resendCooldownTimerId = null;
    if (!this.disposed && !this.resendLimitHit && this.currentState.kind === 'confirming_pair') {
      this.emitState({
        ...this.currentState,
        resendDisabled: false,
      });
    }
  };

  private readonly handleLocalInviteExpiry = (): void => {
    this.localInviteTimerId = null;
    if (!this.disposed && this.currentState.kind === 'awaiting_pair') {
      this.emitInviteExpired();
    }
  };

  private emitInviteExpired(): void {
    this.inviteSecret = null;
    this.clearLocalInviteTimer();
    this.emitState({ kind: 'invite_expired' });
  }

  private async startWebRtcOffer(): Promise<void> {
    this.closeWebRtc();
    this.pendingRemoteIce = [];
    this.remoteDescriptionSet = false;

    const sessionGen = this.sessionGen;
    let pc: RTCPeerConnection;
    try {
      if (typeof RTCPeerConnection === 'undefined') {
        this.requestRelayFallback();
        return;
      }
      pc = new RTCPeerConnection(RTC_CONFIG);
      pc.addEventListener('icecandidate', this.handleLocalIceCandidate);
      pc.addEventListener('iceconnectionstatechange', this.handleIceConnectionStateChange);
      this.pc = pc;

      const dc = pc.createDataChannel('pose', {
        ordered: false,
        maxRetransmits: 0,
      });
      dc.binaryType = 'arraybuffer';
      dc.addEventListener('open', this.handleDataChannelOpen);
      dc.addEventListener('close', this.handleDataChannelClose);
      dc.addEventListener('message', this.handleDataChannelMessage);
      this.dc = dc;
    } catch {
      if (!this.disposed && sessionGen === this.sessionGen) {
        this.closeWebRtc();
        this.requestRelayFallback();
      }
      return;
    }

    this.directFallbackTimerId = window.setTimeout(
      this.handleDirectFallbackTimeout,
      DIRECT_FALLBACK_TIMEOUT_MS,
    );

    try {
      const offer = await pc.createOffer();
      if (this.disposed || sessionGen !== this.sessionGen || this.pc !== pc) {
        return;
      }
      await pc.setLocalDescription(offer);
      if (this.disposed || sessionGen !== this.sessionGen || this.pc !== pc) {
        return;
      }
      if (offer.sdp) {
        sendControlJson(this.ws, { type: 'signal_offer', sdp: offer.sdp });
      }
    } catch {
      if (!this.disposed && sessionGen === this.sessionGen && this.pc === pc) {
        this.requestRelayFallback();
      }
    }
  }

  private async applyRemoteAnswer(sdp: string): Promise<void> {
    const pc = this.pc;
    const sessionGen = this.sessionGen;
    if (!pc || this.disposed) {
      return;
    }
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp });
      if (this.disposed || sessionGen !== this.sessionGen || this.pc !== pc) {
        return;
      }
      this.remoteDescriptionSet = true;
      await this.flushPendingIceCandidates();
    } catch {
      if (!this.disposed && sessionGen === this.sessionGen && this.pc === pc) {
        this.requestRelayFallback();
      }
    }
  }

  private async applyRemoteIce(candidate: RTCIceCandidateInit): Promise<void> {
    const pc = this.pc;
    if (!pc || this.disposed) {
      return;
    }
    if (!this.remoteDescriptionSet) {
      if (this.pendingRemoteIce.length < 64) {
        this.pendingRemoteIce.push(candidate);
      }
      return;
    }
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Ignora candidatos inválidos ou expirados.
    }
  }

  private async flushPendingIceCandidates(): Promise<void> {
    const pc = this.pc;
    if (!pc || !this.remoteDescriptionSet) {
      return;
    }
    const queued = this.pendingRemoteIce;
    this.pendingRemoteIce = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignora candidatos obsoletos.
      }
    }
  }

  private readonly handleLocalIceCandidate = (event: RTCPeerConnectionIceEvent): void => {
    if (!event.candidate || this.disposed) {
      return;
    }
    sendControlJson(this.ws, {
      type: 'signal_ice',
      candidate: event.candidate.candidate,
      sdp_mid: event.candidate.sdpMid,
      sdp_m_line_index: event.candidate.sdpMLineIndex,
    });
  };

  private readonly handleIceConnectionStateChange = (): void => {
    const pc = this.pc;
    if (!pc || this.disposed || !this.paired) {
      return;
    }

    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      this.clearDisconnectGraceTimer();
      return;
    }

    if (state === 'disconnected') {
      this.callbacks.onFreeze();
      if (this.disconnectGraceTimerId === null) {
        this.disconnectGraceTimerId = window.setTimeout(
          this.handleDisconnectGraceExpired,
          DISCONNECTED_GRACE_MS,
        );
      }
      return;
    }

    if (state === 'failed') {
      this.callbacks.onFreeze();
      this.requestRelayFallback();
    }
  };

  private readonly handleDataChannelOpen = (): void => {
    if (this.disposed || !this.paired || this.activeRoute === 'relay') {
      return;
    }
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    this.wantsRelay = false;
    this.relayRequested = false;
    this.lastDirectTrafficAt = performance.now();
    this.startDcWatchdog();
    sendControlJson(this.ws, { type: 'direct_ready' });
    if (this.currentState.kind === 'queued' || this.currentState.kind === 'relay_full') {
      if (this.hasFirstPose) {
        this.emitState({ kind: 'active', turnWarningSec: this.turnWarningSec });
      } else {
        this.emitState({ kind: 'paired_waiting_pose' });
      }
    }
  };

  private readonly handleDataChannelClose = (): void => {
    this.clearDcWatchdog();
    if (this.disposed || !this.paired) {
      return;
    }
    if (this.activeRoute === 'direct') {
      this.callbacks.onFreeze();
      // Aguarda um instante para processar eventual session_ended simultâneo via WSS.
      this.clearDcCloseDelayTimer();
      this.dcCloseDelayTimerId = window.setTimeout(
        this.handleDcCloseDelayedFallback,
        DC_CLOSE_FALLBACK_DELAY_MS,
      );
    }
  };

  private readonly handleDcCloseDelayedFallback = (): void => {
    this.dcCloseDelayTimerId = null;
    if (!this.disposed && this.paired && this.activeRoute === 'direct') {
      this.requestRelayFallback();
    }
  };

  private readonly handleDataChannelMessage = (event: MessageEvent): void => {
    if (this.disposed || !(event.data instanceof ArrayBuffer)) {
      return;
    }
    this.lastDirectTrafficAt = performance.now();

    // Quadro BYE encerra a sessão imediatamente quando o iPhone desconecta.
    if (isDcByeFrame(event.data)) {
      this.endToPairing('Session Ended');
      return;
    }

    const triggerState = decodeDcTriggerFrame(event.data);
    if (triggerState !== null) {
      this.applyRemoteTrigger(triggerState);
      return;
    }

    // Keepalive de 1 byte diferencia celular imóvel de conexão perdida.
    if (event.data.byteLength === 1) {
      return;
    }
    if (this.activeRoute === 'direct') {
      this.handleIncomingPoseBuffer(event.data);
    }
  };

  private handleIncomingPoseBuffer(buffer: ArrayBuffer): void {
    if (!this.paired || this.activeRoute === 'none') {
      return;
    }
    const decoded = decodePosePacket(buffer, this.activeRouteGen, this.lastSeq);
    if (!decoded) {
      return;
    }
    this.lastSeq = decoded.seq;
    if (!this.hasFirstPose) {
      this.hasFirstPose = true;
      this.callbacks.onFirstPose(decoded.q);
      this.emitState({ kind: 'active', turnWarningSec: this.turnWarningSec });
    } else {
      this.callbacks.onPose(decoded.q);
    }
  }

  private readonly handleDirectFallbackTimeout = (): void => {
    this.directFallbackTimerId = null;
    if (!this.disposed && this.paired && this.dc?.readyState !== 'open') {
      this.requestRelayFallback();
    }
  };

  private readonly handleDisconnectGraceExpired = (): void => {
    this.disconnectGraceTimerId = null;
    if (!this.disposed && this.paired && this.pc?.iceConnectionState !== 'connected') {
      this.requestRelayFallback();
    }
  };

  private startDcWatchdog(): void {
    this.clearDcWatchdog();
    this.dcWatchdogTimerId = window.setInterval(this.handleDcWatchdogTick, 3_000);
  }

  private clearDcWatchdog(): void {
    if (this.dcWatchdogTimerId !== null) {
      window.clearInterval(this.dcWatchdogTimerId);
      this.dcWatchdogTimerId = null;
    }
  }

  private readonly handleDcWatchdogTick = (): void => {
    if (
      this.disposed ||
      this.activeRoute !== 'direct' ||
      !this.dc ||
      this.dc.readyState !== 'open'
    ) {
      return;
    }
    // Sem keepalive nem pose por 9 s, recupera mesmo se ICE mantiver estado connected.
    const silentMs = performance.now() - this.lastDirectTrafficAt;
    if (silentMs >= DC_SILENCE_CHECK_MS && this.lastWsPongAt >= 0) {
      this.callbacks.onFreeze();
      this.requestRelayFallback();
    }
  };

  private requestRelayFallback(): void {
    if (this.disposed || !this.paired || this.activeRoute === 'relay' || this.relayRequested) {
      return;
    }
    this.wantsRelay = true;
    this.relayRequested = true;
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    if (!sendControlJson(this.ws, { type: 'relay_request' })) {
      this.relayRequested = false;
      if (this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES) {
        this.scheduleWsReconnect();
      } else {
        this.endToPairing('Session Ended');
      }
    }
  }

  private emitAwaitingPair(): void {
    if (!this.roomId || !this.inviteSecret) {
      this.emitInviteExpired();
      return;
    }
    const remainingMs = Math.max(0, this.inviteExpiresAtMs - Date.now());
    if (remainingMs <= 0) {
      this.emitInviteExpired();
      return;
    }
    const inviteUrl = `${window.location.origin}/c#${this.roomId}.${this.inviteSecret}`;
    this.clearLocalInviteTimer();
    this.localInviteTimerId = window.setTimeout(this.handleLocalInviteExpiry, remainingMs + 100);
    this.emitState({
      kind: 'awaiting_pair',
      inviteUrl,
      inviteExpiresAtMs: this.inviteExpiresAtMs,
      inviteDurationMs: this.inviteDurationMs,
    });
  }

  private endToPairing(title: string): void {
    this.clearResendCooldownTimer();
    this.resetSessionTransport();
    this.emitState({ kind: 'session_ended', title });
  }

  private applyRemoteTrigger(pressed: boolean): void {
    if (!this.paired || this.remoteTriggerPressed === pressed) {
      return;
    }
    this.remoteTriggerPressed = pressed;
    this.callbacks.onTrigger?.(pressed);
  }

  private resetSessionTransport(): void {
    this.sessionGen += 1;
    this.paired = false;
    this.activeRoute = 'none';
    this.activeRouteGen = 0;
    this.lastSeq = null;
    this.hasFirstPose = false;
    this.turnWarningSec = null;
    this.relayRequested = false;
    this.wantsRelay = false;
    if (this.remoteTriggerPressed) {
      this.remoteTriggerPressed = false;
      this.callbacks.onTrigger?.(false);
    }
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    this.clearDcCloseDelayTimer();
    this.clearDcWatchdog();
    this.closeWebRtc();
  }

  private clearDirectFallbackTimer(): void {
    if (this.directFallbackTimerId !== null) {
      window.clearTimeout(this.directFallbackTimerId);
      this.directFallbackTimerId = null;
    }
  }

  private clearDisconnectGraceTimer(): void {
    if (this.disconnectGraceTimerId !== null) {
      window.clearTimeout(this.disconnectGraceTimerId);
      this.disconnectGraceTimerId = null;
    }
  }

  private clearDcCloseDelayTimer(): void {
    if (this.dcCloseDelayTimerId !== null) {
      window.clearTimeout(this.dcCloseDelayTimerId);
      this.dcCloseDelayTimerId = null;
    }
  }

  private closeWebRtc(): void {
    this.pendingRemoteIce = [];
    this.remoteDescriptionSet = false;
    if (this.dc) {
      const dc = this.dc;
      this.dc = null;
      dc.removeEventListener('open', this.handleDataChannelOpen);
      dc.removeEventListener('close', this.handleDataChannelClose);
      dc.removeEventListener('message', this.handleDataChannelMessage);
      try {
        dc.close();
      } catch {
        // Ignora erro de fechamento.
      }
    }
    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      pc.removeEventListener('icecandidate', this.handleLocalIceCandidate);
      pc.removeEventListener('iceconnectionstatechange', this.handleIceConnectionStateChange);
      try {
        pc.close();
      } catch {
        // Ignora erro de fechamento.
      }
    }
  }
}
