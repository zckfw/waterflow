import type { ParsedInvite, Quaternion, RouteMode, ServerMessage } from '../core/protocol';
import { parseInviteFragment, parseServerMessage } from '../core/protocol';
import type { SensorStatus } from './sensors';
import { OrientationSensor } from './sensors';
import {
  backoffDelayMs,
  buildWsUrl,
  DC_BYE_FRAME,
  DC_KEEPALIVE_FRAME,
  DC_KEEPALIVE_INTERVAL_MS,
  DIRECT_FALLBACK_TIMEOUT_MS,
  DISCONNECTED_GRACE_MS,
  MAX_TRANSIENT_RETRIES,
  PoseTransmitter,
  RTC_CONFIG,
  sendControlJson,
  WS_CLOSE_FLUSH_DELAY_MS,
  WS_PING_INTERVAL_MS,
} from './transport';

export type ControllerUiState =
  | { kind: 'missing_invite' }
  | { kind: 'connecting' }
  | { kind: 'pairing_request'; notice: string | null }
  | { kind: 'verification_code'; code: string; dismissed: boolean; notice: string | null }
  | { kind: 'needs_motion'; notice: string | null }
  | { kind: 'linking' }
  | { kind: 'queued'; position: number }
  | { kind: 'relay_full' }
  | { kind: 'active'; turnWarningSec: number | null; notice: string | null }
  | { kind: 'turn_ended'; reason: 'queue_turn' | 'session_limit' }
  | { kind: 'invite_expired' }
  | { kind: 'ended'; title: string }
  | { kind: 'unavailable' };

// Consome e limpa o fragmento atual da URL sem reter convites em cache de módulo.
export function consumeInviteFromHashOnce(): ParsedInvite | null {
  const rawHash = window.location.hash;
  if (!rawHash) {
    return null;
  }
  window.history.replaceState(null, '', '/c');
  return parseInviteFragment(rawHash);
}

export class ControllerTransport {
  private onState: (state: ControllerUiState) => void;
  private currentState: ControllerUiState = { kind: 'connecting' };
  private disposed = false;
  private attemptId = 0;
  private sessionGen = 0;

  private roomId: string | null = null;
  private inviteSecret: string | null = null;
  private controllerSecret: string | null = null;
  private pairCode: string | null = null;
  private pairingAllowed = false;
  private codeDismissed = false;

  private ws: WebSocket | null = null;
  private wsPingTimerId: number | null = null;
  private wsReconnectTimerId: number | null = null;
  private wsReconnectAttempt = 0;

  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private pendingRemoteIce: RTCIceCandidateInit[] = [];
  private remoteDescriptionSet = false;
  private directFallbackTimerId: number | null = null;
  private disconnectGraceTimerId: number | null = null;
  private dcKeepaliveTimerId: number | null = null;

  private paired = false;
  private channelReady = false;
  private queuedPosition: number | null = null;
  private activeRoute: RouteMode = 'none';
  private activeRouteGen = 0;
  private turnWarningSec: number | null = null;
  private relayRequested = false;
  private wantsRelay = false;

  private motionEnabled = false;
  private sensorReady = false;
  private sensorNotice: string | null = null;
  private latestPose: Quaternion | null = null;

  private readonly sensor = new OrientationSensor();
  private readonly transmitter = new PoseTransmitter();

  constructor(onState: (state: ControllerUiState) => void) {
    this.onState = onState;
  }

  setOnState(onState: (state: ControllerUiState) => void): void {
    this.onState = onState;
    this.onState(this.currentState);
  }

  private emitState(state: ControllerUiState): void {
    this.currentState = state;
    this.onState(state);
  }

  start(): void {
    if (this.disposed) {
      return;
    }
    const invite = consumeInviteFromHashOnce();
    if (!invite) {
      this.emitState({ kind: 'missing_invite' });
      return;
    }
    this.startWithInvite(invite);
  }

  // Inicia um novo pareamento diretamente a partir do scanner de câmera embutido.
  startWithInvite(invite: ParsedInvite): void {
    if (this.disposed) {
      return;
    }
    this.resetInternalState(false);
    this.roomId = invite.roomId;
    this.inviteSecret = invite.inviteSecret;
    this.emitState({ kind: 'connecting' });
    this.openWebSocket();
  }

  returnToStart(): void {
    if (this.disposed) {
      return;
    }
    this.resetInternalState(false);
    this.emitState({ kind: 'missing_invite' });
  }

  // Deve ser chamado direto no toque em "Allow" para o iOS aceitar requestPermission no gesto.
  async allowPairingFromGesture(): Promise<void> {
    const attempt = this.attemptId;
    const perm = await this.sensor.requestPermissionFromGesture();
    if (this.disposed || attempt !== this.attemptId || (!this.pairCode && !this.paired)) {
      return;
    }

    if (!perm.ok) {
      this.motionEnabled = false;
      this.sensorReady = false;
      this.sensorNotice =
        perm.reason === 'unsupported'
          ? 'Orientation sensors are unavailable in this browser.'
          : 'Motion permission was denied. Allow access and try again.';
      this.syncUiState();
      return;
    }

    this.pairingAllowed = true;
    this.codeDismissed = false;
    this.motionEnabled = true;
    this.sensorNotice = null;
    this.sensor.start(this.handleSensorPose, this.handleSensorStatus);
    this.syncUiState();
  }

  declinePairing(): void {
    if (this.disposed) {
      return;
    }
    sendControlJson(this.ws, { type: 'pair_cancel' });
    this.stopAllAndEnd('Pairing Cancelled', true);
  }

  dismissCodeCard(): void {
    if (this.disposed || this.paired) {
      return;
    }
    this.codeDismissed = true;
    this.syncUiState();
  }

  showCodeCard(): void {
    if (this.disposed || this.paired) {
      return;
    }
    this.codeDismissed = false;
    this.syncUiState();
  }

  // Fallback para reativar sensores caso a sessão já esteja pareada sem amostras válidas.
  async activateMotionFromGesture(): Promise<void> {
    const attempt = this.attemptId;
    const perm = await this.sensor.requestPermissionFromGesture();
    if (this.disposed || attempt !== this.attemptId || !this.paired) {
      return;
    }

    if (!perm.ok) {
      this.motionEnabled = false;
      this.sensorReady = false;
      this.sensorNotice =
        perm.reason === 'unsupported'
          ? 'Orientation sensors are unavailable in this browser.'
          : 'Motion permission was denied. Allow access and try again.';
      this.syncUiState();
      return;
    }

    this.motionEnabled = true;
    this.sensorNotice = null;
    this.sensor.start(this.handleSensorPose, this.handleSensorStatus);
    this.syncUiState();
  }

  recalibrate(): void {
    if (this.disposed || !this.motionEnabled) {
      return;
    }
    this.sensorNotice = null;
    this.latestPose = null;
    this.sensor.recalibrate();
    this.syncUiState();
  }

  leaveQueue(): void {
    if (this.disposed) {
      return;
    }
    sendControlJson(this.ws, { type: 'relay_leave' });
    this.stopAllAndEnd('Session Ended', true);
  }

  rejoinQueue(): void {
    if (this.disposed || !this.paired) {
      return;
    }
    this.wantsRelay = true;
    this.relayRequested = true;
    if (!sendControlJson(this.ws, { type: 'relay_request' })) {
      this.relayRequested = false;
      this.scheduleWsReconnect();
    }
  }

  disconnect(): void {
    if (this.disposed) {
      return;
    }
    // Envia BYE pelo DataChannel e disconnect pelo WSS com breve janela de flush no iOS.
    this.sendDcBye();
    sendControlJson(this.ws, { type: 'disconnect' });
    this.stopAllAndEnd('Session Ended', true);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.paired) {
      this.sendDcBye();
      sendControlJson(this.ws, { type: 'disconnect' });
    } else if (this.pairCode) {
      sendControlJson(this.ws, { type: 'pair_cancel' });
    }
    this.resetInternalState(false);
  }

  private sendDcBye(): void {
    if (this.dc && this.dc.readyState === 'open') {
      try {
        this.dc.send(DC_BYE_FRAME);
      } catch {
        // Ignora erro se o canal já estiver fechando.
      }
    }
  }

  private openWebSocket(): void {
    if (this.disposed || !this.roomId) {
      return;
    }
    this.closeWebSocket(false);

    const ws = new WebSocket(buildWsUrl(this.roomId));
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', this.handleWsOpen);
    ws.addEventListener('message', this.handleWsMessage);
    ws.addEventListener('close', this.handleWsClose);
    ws.addEventListener('error', this.handleWsError);
    this.ws = ws;
  }

  private closeWebSocket(flushFirst: boolean): void {
    this.clearWsTimers();
    if (!this.ws) {
      return;
    }
    const ws = this.ws;
    this.ws = null;
    ws.removeEventListener('open', this.handleWsOpen);
    ws.removeEventListener('message', this.handleWsMessage);
    ws.removeEventListener('close', this.handleWsClose);
    ws.removeEventListener('error', this.handleWsError);

    const doClose = (): void => {
      try {
        ws.close(1000, 'disconnect');
      } catch {
        // Ignora erro de fechamento.
      }
    };

    if (flushFirst && ws.readyState === WebSocket.OPEN) {
      window.setTimeout(doClose, WS_CLOSE_FLUSH_DELAY_MS);
    } else {
      doClose();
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

  private readonly handleWsOpen = (): void => {
    if (this.disposed) {
      return;
    }

    if (this.paired && this.controllerSecret) {
      sendControlJson(this.ws, {
        type: 'auth_controller_resume',
        controller_secret: this.controllerSecret,
      });
    } else if (this.inviteSecret) {
      const invite = this.inviteSecret;
      // Nunca reutiliza um convite já consumido em tentativas futuras.
      this.inviteSecret = null;
      sendControlJson(this.ws, {
        type: 'auth_controller',
        invite_secret: invite,
      });
    } else {
      this.stopAllAndEnd('Session Ended', false);
      return;
    }

    this.transmitter.updateChannels(this.dc, this.ws);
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
    // Fechamento tratado pelo listener de close.
  };

  private readonly handleWsClose = (event: CloseEvent): void => {
    this.clearWsTimers();
    this.ws = null;
    this.transmitter.updateChannels(this.dc, null);
    if (this.disposed) {
      return;
    }

    if (event.code === 4003 || event.code === 4002 || event.code === 4001) {
      if (this.currentState.kind === 'connecting') {
        this.emitState({ kind: 'unavailable' });
      }
      return;
    }

    const directHealthy = this.dc !== null && this.dc.readyState === 'open';
    if (!this.paired && !directHealthy) {
      this.sensor.stop();
      this.transmitter.stop();
      this.emitState({ kind: 'unavailable' });
      return;
    }

    // Preserva a rota WebRTC direta se apenas a sinalização cair.
    if (this.controllerSecret && this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES) {
      this.scheduleWsReconnect();
    } else if (!directHealthy) {
      this.stopAllAndEnd('Session Ended', false);
    }
  };

  private scheduleWsReconnect(): void {
    if (this.disposed || this.wsReconnectTimerId !== null) {
      return;
    }
    if (!this.controllerSecret || this.wsReconnectAttempt >= MAX_TRANSIENT_RETRIES) {
      return;
    }
    this.wsReconnectAttempt += 1;
    const delay = backoffDelayMs(this.wsReconnectAttempt);
    this.wsReconnectTimerId = window.setTimeout(this.handleWsReconnectTimer, delay);
  }

  private readonly handleWsReconnectTimer = (): void => {
    this.wsReconnectTimerId = null;
    if (!this.disposed && this.paired && this.controllerSecret) {
      this.openWebSocket();
    }
  };

  private readonly handleWsMessage = (event: MessageEvent): void => {
    if (this.disposed || typeof event.data !== 'string' || event.data === 'pong') {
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
      case 'pair_pending': {
        this.wsReconnectAttempt = 0;
        this.pairCode = msg.code;
        this.controllerSecret = msg.controller_secret;
        this.pairingAllowed = false;
        this.codeDismissed = false;
        this.syncUiState();
        break;
      }

      case 'pair_code_refreshed': {
        this.pairCode = msg.code;
        this.codeDismissed = false;
        this.syncUiState();
        break;
      }

      case 'pair_confirmed': {
        this.sessionGen += 1;
        this.paired = true;
        // Libera o código de verificação da memória assim que o par é confirmado.
        this.pairCode = null;
        this.channelReady = false;
        this.queuedPosition = null;
        this.activeRoute = msg.route;
        this.activeRouteGen = msg.route_gen;
        this.relayRequested = false;
        this.wantsRelay = false;
        if (this.prepareWebRtcPeer()) {
          this.directFallbackTimerId = window.setTimeout(
            this.handleDirectFallbackTimeout,
            DIRECT_FALLBACK_TIMEOUT_MS,
          );
        } else {
          this.requestRelayFallback();
        }
        this.syncUiState();
        break;
      }

      case 'pair_rejected': {
        const title =
          msg.reason === 'expired'
            ? 'Pairing Expired'
            : msg.reason === 'too_many_attempts'
              ? 'Too Many Attempts'
              : 'Pairing Cancelled';
        this.stopAllAndEnd(title, false);
        break;
      }

      case 'signal_offer': {
        void this.handleRemoteOffer(msg.sdp);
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
        this.wsReconnectAttempt = 0;
        this.queuedPosition = null;
        this.relayRequested = false;
        this.activeRoute = msg.route;
        this.activeRouteGen = msg.route_gen;
        this.turnWarningSec = null;
        sendControlJson(this.ws, { type: 'route_ack', route_gen: msg.route_gen });

        if (msg.route === 'relay') {
          this.wantsRelay = false;
          this.clearDirectFallbackTimer();
          this.clearDisconnectGraceTimer();
          this.closeWebRtc();
          this.channelReady = this.ws !== null && this.ws.readyState === WebSocket.OPEN;
        } else if (msg.route === 'direct') {
          this.channelReady = this.dc !== null && this.dc.readyState === 'open';
          if (this.channelReady) {
            this.wantsRelay = false;
          } else if (this.wantsRelay) {
            this.relayRequested = true;
            sendControlJson(this.ws, { type: 'relay_request' });
          }
        } else {
          this.channelReady = false;
        }

        this.transmitter.configure(this.activeRoute, this.activeRouteGen, this.dc, this.ws);
        if (this.channelReady && this.sensorReady && this.latestPose) {
          this.transmitter.push(this.latestPose);
        }
        this.syncUiState();
        break;
      }

      case 'relay_queued': {
        this.channelReady = false;
        this.queuedPosition = msg.position;
        this.transmitter.configure('none', 0, null, null);
        this.emitState({ kind: 'queued', position: msg.position });
        break;
      }

      case 'relay_full': {
        this.channelReady = false;
        this.relayRequested = false;
        this.wantsRelay = false;
        this.queuedPosition = null;
        this.transmitter.configure('none', 0, null, null);
        this.emitState({ kind: 'relay_full' });
        break;
      }

      case 'relay_turn_warning': {
        this.turnWarningSec =
          msg.remaining_ms === 0 ? null : Math.max(1, Math.ceil(msg.remaining_ms / 1000));
        this.syncUiState();
        break;
      }

      case 'relay_turn_ended': {
        this.channelReady = false;
        this.activeRoute = 'none';
        this.relayRequested = false;
        this.wantsRelay = false;
        this.turnWarningSec = null;
        this.transmitter.configure('none', 0, null, null);
        this.emitState({
          kind: 'turn_ended',
          reason: msg.reason === 'session_limit' ? 'session_limit' : 'queue_turn',
        });
        break;
      }

      case 'session_ended': {
        this.stopAllAndEnd('Session Ended', false);
        break;
      }

      case 'error': {
        if (msg.code === 'invite_expired' || msg.code === 'room_full') {
          this.resetInternalState(false);
          this.emitState({ kind: 'invite_expired' });
        } else if (msg.code === 'relay_unavailable') {
          this.relayRequested = false;
          this.wantsRelay = false;
          this.emitState({ kind: 'relay_full' });
        } else if (!this.paired) {
          this.resetInternalState(false);
          this.emitState({ kind: 'unavailable' });
        } else {
          this.stopAllAndEnd('Session Ended', false);
        }
        break;
      }

      case 'host_ready':
      case 'pair_request':
      case 'pair_code_invalid':
      case 'pair_code_resent':
      case 'invite_expired':
      case 'signal_answer':
        break;
    }
  }

  private prepareWebRtcPeer(): boolean {
    this.closeWebRtc();
    this.pendingRemoteIce = [];
    this.remoteDescriptionSet = false;

    try {
      if (typeof RTCPeerConnection === 'undefined') {
        return false;
      }
      const pc = new RTCPeerConnection(RTC_CONFIG);
      pc.addEventListener('icecandidate', this.handleLocalIceCandidate);
      pc.addEventListener('iceconnectionstatechange', this.handleIceConnectionStateChange);
      pc.addEventListener('datachannel', this.handleDataChannelEvent);
      this.pc = pc;
      return true;
    } catch {
      this.closeWebRtc();
      return false;
    }
  }

  private async handleRemoteOffer(sdp: string): Promise<void> {
    if (!this.paired || this.disposed) {
      return;
    }
    const sessionGen = this.sessionGen;
    if (!this.pc && !this.prepareWebRtcPeer()) {
      this.requestRelayFallback();
      return;
    }
    const pc = this.pc;
    if (!pc) {
      return;
    }
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      if (this.disposed || sessionGen !== this.sessionGen || this.pc !== pc) {
        return;
      }
      this.remoteDescriptionSet = true;
      await this.flushPendingIceCandidates();
      const answer = await pc.createAnswer();
      if (this.disposed || sessionGen !== this.sessionGen || this.pc !== pc) {
        return;
      }
      await pc.setLocalDescription(answer);
      if (this.disposed || sessionGen !== this.sessionGen || this.pc !== pc) {
        return;
      }
      if (answer.sdp) {
        sendControlJson(this.ws, { type: 'signal_answer', sdp: answer.sdp });
      }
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
      // Ignora candidatos inválidos.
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
      if (this.disconnectGraceTimerId === null) {
        this.disconnectGraceTimerId = window.setTimeout(
          this.handleDisconnectGraceExpired,
          DISCONNECTED_GRACE_MS,
        );
      }
      return;
    }
    if (state === 'failed') {
      this.requestRelayFallback();
    }
  };

  private readonly handleDataChannelEvent = (event: RTCDataChannelEvent): void => {
    if (this.disposed) {
      return;
    }
    const dc = event.channel;
    dc.binaryType = 'arraybuffer';
    dc.addEventListener('open', this.handleDataChannelOpen);
    dc.addEventListener('close', this.handleDataChannelClose);
    this.dc = dc;
    if (dc.readyState === 'open') {
      this.handleDataChannelOpen();
    }
  };

  private readonly handleDataChannelOpen = (): void => {
    if (this.disposed || !this.paired || this.activeRoute === 'relay') {
      return;
    }
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    this.queuedPosition = null;
    this.relayRequested = false;
    this.wantsRelay = false;
    this.channelReady = true;
    this.startDcKeepalive();
    this.transmitter.configure(this.activeRoute, this.activeRouteGen, this.dc, this.ws);
    sendControlJson(this.ws, { type: 'direct_ready' });
    if (this.sensorReady && this.latestPose) {
      this.transmitter.push(this.latestPose);
    }
    this.syncUiState();
  };

  private readonly handleDataChannelClose = (): void => {
    this.clearDcKeepalive();
    if (this.disposed || !this.paired) {
      return;
    }
    if (this.activeRoute === 'direct') {
      this.channelReady = false;
      this.syncUiState();
      this.requestRelayFallback();
    }
  };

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

  private startDcKeepalive(): void {
    this.clearDcKeepalive();
    this.dcKeepaliveTimerId = window.setInterval(
      this.handleDcKeepaliveTick,
      DC_KEEPALIVE_INTERVAL_MS,
    );
  }

  private clearDcKeepalive(): void {
    if (this.dcKeepaliveTimerId !== null) {
      window.clearInterval(this.dcKeepaliveTimerId);
      this.dcKeepaliveTimerId = null;
    }
  }

  private readonly handleDcKeepaliveTick = (): void => {
    if (this.dc && this.dc.readyState === 'open' && this.dc.bufferedAmount === 0) {
      try {
        this.dc.send(DC_KEEPALIVE_FRAME);
      } catch {
        // Ignora erro transitório de keepalive.
      }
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
      if (this.controllerSecret && this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES) {
        this.scheduleWsReconnect();
      } else {
        this.stopAllAndEnd('Session Ended', false);
      }
    }
  }

  private readonly handleSensorPose = (pose: Quaternion): void => {
    this.latestPose = pose;
    if (
      !this.paired ||
      !this.channelReady ||
      this.queuedPosition !== null ||
      this.activeRoute === 'none'
    ) {
      return;
    }
    this.transmitter.push(pose);
  };

  private readonly handleSensorStatus = (status: SensorStatus): void => {
    if (status.kind === 'ready') {
      this.sensorReady = true;
      this.sensorNotice = null;
      if (this.paired && this.channelReady && this.latestPose && this.queuedPosition === null) {
        this.transmitter.push(this.latestPose);
      }
    } else if (status.kind === 'no_events') {
      this.sensorReady = false;
      this.motionEnabled = false;
      this.sensor.stop();
      this.sensorNotice = 'No orientation data received. Enable motion again over HTTPS.';
    } else if (status.kind === 'recalibrated_rotation') {
      // Invalida a pose anterior da base antiga antes da nova calibração.
      this.latestPose = null;
      this.sensorNotice = 'Orientation re-anchored after screen rotation.';
    }
    this.syncUiState();
  };

  private syncUiState(): void {
    if (this.disposed) {
      return;
    }
    if (this.queuedPosition !== null) {
      this.emitState({ kind: 'queued', position: this.queuedPosition });
      return;
    }
    if (!this.paired) {
      if (this.pairCode) {
        if (!this.pairingAllowed) {
          this.emitState({
            kind: 'pairing_request',
            notice: this.sensorNotice,
          });
        } else {
          this.emitState({
            kind: 'verification_code',
            code: this.pairCode,
            dismissed: this.codeDismissed,
            notice: this.sensorNotice,
          });
        }
      }
      return;
    }

    if (!this.motionEnabled) {
      this.emitState({
        kind: 'needs_motion',
        notice: this.sensorNotice,
      });
      return;
    }

    // Só exibe recalibrate quando a rota e os sensores estão realmente ativos.
    if (!this.channelReady || !this.sensorReady) {
      this.emitState({ kind: 'linking' });
      return;
    }

    this.emitState({
      kind: 'active',
      turnWarningSec: this.turnWarningSec,
      notice: this.sensorNotice,
    });
  }

  private resetInternalState(flushWs: boolean): void {
    this.attemptId += 1;
    this.sessionGen += 1;
    this.paired = false;
    this.pairingAllowed = false;
    this.codeDismissed = false;
    this.channelReady = false;
    this.queuedPosition = null;
    this.activeRoute = 'none';
    this.activeRouteGen = 0;
    this.turnWarningSec = null;
    this.relayRequested = false;
    this.wantsRelay = false;
    this.motionEnabled = false;
    this.sensorReady = false;
    this.sensorNotice = null;
    this.latestPose = null;
    this.roomId = null;
    this.inviteSecret = null;
    this.controllerSecret = null;
    this.pairCode = null;
    this.wsReconnectAttempt = 0;
    this.sensor.stop();
    this.transmitter.stop();
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    this.clearDcKeepalive();
    this.closeWebRtc();
    this.closeWebSocket(flushWs);
  }

  private stopAllAndEnd(title: string, flushWs: boolean): void {
    this.resetInternalState(flushWs);
    if (!this.disposed) {
      this.emitState({ kind: 'ended', title });
    }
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

  private closeWebRtc(): void {
    this.clearDcKeepalive();
    this.pendingRemoteIce = [];
    this.remoteDescriptionSet = false;
    if (this.dc) {
      const dc = this.dc;
      this.dc = null;
      dc.removeEventListener('open', this.handleDataChannelOpen);
      dc.removeEventListener('close', this.handleDataChannelClose);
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
      pc.removeEventListener('datachannel', this.handleDataChannelEvent);
      try {
        pc.close();
      } catch {
        // Ignora erro de fechamento.
      }
    }
  }
}
