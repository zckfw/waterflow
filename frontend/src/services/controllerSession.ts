import type { Quaternion, RouteMode, ServerMessage } from '../core/protocol';
import { isValidToken, parseServerMessage } from '../core/protocol';
import type { SensorStatus } from './sensors';
import { OrientationSensor } from './sensors';
import {
  DC_KEEPALIVE_INTERVAL_MS,
  DIRECT_FALLBACK_TIMEOUT_MS,
  DISCONNECTED_GRACE_MS,
  MAX_TRANSIENT_RETRIES,
  PoseTransmitter,
  RTC_CONFIG,
  WS_PING_INTERVAL_MS,
  backoffDelayMs,
  buildWsUrl,
  sendControlJson,
} from './transport';

export interface ParsedInvite {
  roomId: string;
  inviteSecret: string;
}

export type ControllerUiState =
  | { kind: 'missing_invite' }
  | { kind: 'connecting' }
  | { kind: 'pairing'; code: string; motionEnabled: boolean; notice: string | null }
  | { kind: 'needs_motion'; notice: string | null }
  | { kind: 'queued'; position: number }
  | { kind: 'relay_full' }
  | { kind: 'active'; turnWarningSec: number | null; notice: string | null }
  | { kind: 'turn_ended' }
  | { kind: 'invite_expired' }
  | { kind: 'ended'; message: string }
  | { kind: 'unavailable' };

let cachedInvite: ParsedInvite | null | undefined;

export function consumeInviteFromHashOnce(): ParsedInvite | null {
  if (cachedInvite !== undefined) {
    return cachedInvite;
  }

  const rawHash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;

  if (window.location.hash) {
    window.history.replaceState(null, '', '/c');
  }

  const dotIdx = rawHash.indexOf('.');
  if (dotIdx <= 0) {
    cachedInvite = null;
    return null;
  }

  const roomId = rawHash.slice(0, dotIdx);
  const inviteSecret = rawHash.slice(dotIdx + 1);
  if (!isValidToken(roomId) || !isValidToken(inviteSecret)) {
    cachedInvite = null;
    return null;
  }

  cachedInvite = { roomId, inviteSecret };
  return cachedInvite;
}

export class ControllerTransport {
  private onState: (state: ControllerUiState) => void;
  private currentState: ControllerUiState = { kind: 'connecting' };
  private disposed = false;

  private roomId: string | null = null;
  private inviteSecret: string | null = null;
  private controllerSecret: string | null = null;
  private pairCode: string | null = null;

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
  private queuedPosition: number | null = null;
  private activeRoute: RouteMode = 'none';
  private activeRouteGen = 0;
  private turnWarningSec: number | null = null;
  private relayRequested = false;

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

    this.roomId = invite.roomId;
    this.inviteSecret = invite.inviteSecret;
    this.emitState({ kind: 'connecting' });
    this.openWebSocket();
  }

  /**
   * Must be invoked directly from the button click handler so iOS Safari/Chrome
   * honors DeviceOrientationEvent.requestPermission() inside the user gesture.
   */
  async activateMotionFromGesture(): Promise<void> {
    const perm = await this.sensor.requestPermissionFromGesture();
    if (this.disposed) {
      return;
    }

    if (!perm.ok) {
      this.motionEnabled = false;
      this.sensorReady = false;
      this.sensorNotice =
        perm.reason === 'unsupported'
          ? 'sensores de orientação indisponíveis neste navegador'
          : 'permissão de movimento negada — permita o acesso e tente novamente';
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
    this.sensor.recalibrate();
    this.syncUiState();
  }

  leaveQueue(): void {
    if (this.disposed) {
      return;
    }
    sendControlJson(this.ws, { type: 'relay_leave' });
    this.stopAllAndEnd('sessão encerrada');
  }

  rejoinQueue(): void {
    if (this.disposed || !this.paired) {
      return;
    }
    this.relayRequested = true;
    sendControlJson(this.ws, { type: 'relay_request' });
  }

  disconnect(): void {
    if (this.disposed) {
      return;
    }
    sendControlJson(this.ws, { type: 'disconnect' });
    this.stopAllAndEnd('desconectado');
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.paired) {
      sendControlJson(this.ws, { type: 'disconnect' });
    }
    this.sensor.stop();
    this.transmitter.stop();
    this.closeWebRtc();
    this.closeWebSocket();
    this.inviteSecret = null;
    this.controllerSecret = null;
  }

  private openWebSocket(): void {
    if (this.disposed || !this.roomId) {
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
        // Ignore close errors.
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

  private readonly handleWsOpen = (): void => {
    if (this.disposed) {
      return;
    }
    this.wsReconnectAttempt = 0;

    if (this.paired && this.controllerSecret) {
      sendControlJson(this.ws, {
        type: 'auth_controller_resume',
        controller_secret: this.controllerSecret,
      });
    } else if (this.inviteSecret) {
      const invite = this.inviteSecret;
      // Never reuse consumed invite on subsequent attempts.
      this.inviteSecret = null;
      sendControlJson(this.ws, {
        type: 'auth_controller',
        invite_secret: invite,
      });
    } else {
      this.stopAllAndEnd('leia um novo QR no computador');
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
        // Handled on close.
      }
    }
  };

  private readonly handleWsError = (): void => {
    // Handled on close.
  };

  private readonly handleWsClose = (event: CloseEvent): void => {
    this.clearWsTimers();
    this.ws = null;
    this.transmitter.updateChannels(this.dc, null);
    if (this.disposed) {
      return;
    }

    if (event.code === 4003 || event.code === 4002 || event.code === 4001) {
      return;
    }

    const directHealthy = this.dc !== null && this.dc.readyState === 'open';
    if (!this.paired && !directHealthy) {
      this.sensor.stop();
      this.transmitter.stop();
      this.emitState({ kind: 'unavailable' });
      return;
    }

    // Preserve healthy direct WebRTC route if only signaling drops.
    if (this.controllerSecret && this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES) {
      this.wsReconnectAttempt += 1;
      const delay = backoffDelayMs(this.wsReconnectAttempt);
      this.wsReconnectTimerId = window.setTimeout(this.handleWsReconnectTimer, delay);
    } else if (!directHealthy) {
      this.stopAllAndEnd('conexão encerrada');
    }
  };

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
        this.pairCode = msg.code;
        this.controllerSecret = msg.controller_secret;
        this.syncUiState();
        break;
      }

      case 'pair_confirmed': {
        this.paired = true;
        this.queuedPosition = null;
        this.activeRoute = msg.route;
        this.activeRouteGen = msg.route_gen;
        this.relayRequested = false;
        this.prepareWebRtcPeer();
        this.directFallbackTimerId = window.setTimeout(
          this.handleDirectFallbackTimeout,
          DIRECT_FALLBACK_TIMEOUT_MS,
        );
        this.syncUiState();
        break;
      }

      case 'pair_rejected': {
        this.stopAllAndEnd(
          msg.reason === 'expired'
            ? 'pareamento expirado — leia um novo QR no computador'
            : 'pareamento recusado no computador',
        );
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
        this.queuedPosition = null;
        this.activeRoute = msg.route;
        this.activeRouteGen = msg.route_gen;
        this.turnWarningSec = null;
        sendControlJson(this.ws, { type: 'route_ack', route_gen: msg.route_gen });

        if (msg.route === 'relay') {
          this.clearDirectFallbackTimer();
          this.clearDisconnectGraceTimer();
          this.closeWebRtc();
        }
        this.transmitter.configure(this.activeRoute, this.activeRouteGen, this.dc, this.ws);
        if (this.sensorReady && this.latestPose) {
          this.transmitter.push(this.latestPose);
        }
        this.syncUiState();
        break;
      }

      case 'relay_queued': {
        this.queuedPosition = msg.position;
        this.transmitter.configure('none', 0, null, null);
        this.emitState({ kind: 'queued', position: msg.position });
        break;
      }

      case 'relay_full': {
        this.relayRequested = false;
        this.queuedPosition = null;
        this.transmitter.configure('none', 0, null, null);
        this.emitState({ kind: 'relay_full' });
        break;
      }

      case 'relay_turn_warning': {
        this.turnWarningSec = Math.max(1, Math.ceil(msg.remaining_ms / 1000));
        this.syncUiState();
        break;
      }

      case 'relay_turn_ended': {
        this.activeRoute = 'none';
        this.relayRequested = false;
        this.transmitter.configure('none', 0, null, null);
        this.emitState({ kind: 'turn_ended' });
        break;
      }

      case 'session_ended': {
        this.stopAllAndEnd('sessão encerrada');
        break;
      }

      case 'error': {
        if (msg.code === 'invite_expired' || msg.code === 'room_full') {
          this.sensor.stop();
          this.transmitter.stop();
          this.closeWebRtc();
          this.closeWebSocket();
          this.emitState({ kind: 'invite_expired' });
        } else if (msg.code === 'relay_unavailable') {
          this.relayRequested = false;
          this.emitState({ kind: 'relay_full' });
        } else if (!this.paired) {
          this.sensor.stop();
          this.transmitter.stop();
          this.emitState({ kind: 'unavailable' });
        } else {
          this.stopAllAndEnd('conexão encerrada');
        }
        break;
      }

      case 'host_ready':
      case 'pair_request':
      case 'invite_expired':
      case 'signal_answer':
        break;
    }
  }

  private prepareWebRtcPeer(): void {
    this.closeWebRtc();
    this.pendingRemoteIce = [];
    this.remoteDescriptionSet = false;

    const pc = new RTCPeerConnection(RTC_CONFIG);
    pc.addEventListener('icecandidate', this.handleLocalIceCandidate);
    pc.addEventListener('iceconnectionstatechange', this.handleIceConnectionStateChange);
    pc.addEventListener('datachannel', this.handleDataChannelEvent);
    this.pc = pc;
  }

  private async handleRemoteOffer(sdp: string): Promise<void> {
    if (!this.paired || this.disposed) {
      return;
    }
    if (!this.pc) {
      this.prepareWebRtcPeer();
    }
    const pc = this.pc;
    if (!pc) {
      return;
    }
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      this.remoteDescriptionSet = true;
      await this.flushPendingIceCandidates();
      const answer = await pc.createAnswer();
      if (this.disposed || this.pc !== pc) {
        return;
      }
      await pc.setLocalDescription(answer);
      if (answer.sdp) {
        sendControlJson(this.ws, { type: 'signal_answer', sdp: answer.sdp });
      }
    } catch {
      this.requestRelayFallback();
    }
  }

  private async applyRemoteIce(candidate: RTCIceCandidateInit): Promise<void> {
    const pc = this.pc;
    if (!pc || this.disposed) {
      return;
    }
    if (!this.remoteDescriptionSet) {
      this.pendingRemoteIce.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Ignore invalid candidates.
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
        // Ignore stale candidates.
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
    if (this.disposed || !this.paired) {
      return;
    }
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    this.startDcKeepalive();
    this.transmitter.configure(this.activeRoute, this.activeRouteGen, this.dc, this.ws);
    sendControlJson(this.ws, { type: 'direct_ready' });
    if (this.sensorReady && this.latestPose) {
      this.transmitter.push(this.latestPose);
    }
  };

  private readonly handleDataChannelClose = (): void => {
    this.clearDcKeepalive();
    if (this.disposed || !this.paired) {
      return;
    }
    if (this.activeRoute === 'direct') {
      this.requestRelayFallback();
    }
  };

  private readonly handleDirectFallbackTimeout = (): void => {
    this.directFallbackTimerId = null;
    if (!this.disposed && this.paired && (!this.dc || this.dc.readyState !== 'open')) {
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
    this.dcKeepaliveTimerId = window.setInterval(this.handleDcKeepaliveTick, DC_KEEPALIVE_INTERVAL_MS);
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
        this.dc.send(new Uint8Array([0]));
      } catch {
        // Ignore transient send error.
      }
    }
  };

  private requestRelayFallback(): void {
    if (this.disposed || !this.paired || this.activeRoute === 'relay' || this.relayRequested) {
      return;
    }
    this.relayRequested = true;
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    if (!sendControlJson(this.ws, { type: 'relay_request' })) {
      if (this.controllerSecret && this.wsReconnectAttempt < MAX_TRANSIENT_RETRIES) {
        this.relayRequested = false;
        this.wsReconnectAttempt += 1;
        this.wsReconnectTimerId = window.setTimeout(
          this.handleWsReconnectTimer,
          backoffDelayMs(this.wsReconnectAttempt),
        );
      } else {
        this.stopAllAndEnd('conexão encerrada');
      }
    }
  }

  private readonly handleSensorPose = (pose: Quaternion): void => {
    this.latestPose = pose;
    if (!this.paired || this.queuedPosition !== null || this.activeRoute === 'none') {
      return;
    }
    this.transmitter.push(pose);
  };

  private readonly handleSensorStatus = (status: SensorStatus): void => {
    if (status.kind === 'ready') {
      this.sensorReady = true;
      this.sensorNotice = null;
      if (this.paired && this.latestPose && this.queuedPosition === null) {
        this.transmitter.push(this.latestPose);
      }
    } else if (status.kind === 'no_events') {
      this.sensorReady = false;
      this.motionEnabled = false;
      this.sensor.stop();
      this.sensorNotice = 'nenhum dado de orientação recebido — tente ativar novamente em HTTPS';
    } else if (status.kind === 'recalibrated_rotation') {
      this.sensorNotice = 'base ajustada após girar a tela';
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
        this.emitState({
          kind: 'pairing',
          code: this.pairCode,
          motionEnabled: this.motionEnabled,
          notice: this.sensorNotice,
        });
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

    this.emitState({
      kind: 'active',
      turnWarningSec: this.turnWarningSec,
      notice: this.sensorNotice,
    });
  }

  private stopAllAndEnd(message: string): void {
    this.paired = false;
    this.queuedPosition = null;
    this.activeRoute = 'none';
    this.activeRouteGen = 0;
    this.relayRequested = false;
    this.controllerSecret = null;
    this.sensor.stop();
    this.transmitter.stop();
    this.clearDirectFallbackTimer();
    this.clearDisconnectGraceTimer();
    this.clearDcKeepalive();
    this.closeWebRtc();
    this.closeWebSocket();
    if (!this.disposed) {
      this.emitState({ kind: 'ended', message });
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
        // Ignore close errors.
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
        // Ignore close errors.
      }
    }
  }
}
