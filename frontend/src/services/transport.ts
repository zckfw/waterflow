import type { ClientMessage, Quaternion, RouteMode } from '../core/protocol';
import { encodePosePacket, POSE_PACKET_LEN } from '../core/protocol';

export const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
};

export const DIRECT_FALLBACK_TIMEOUT_MS = 6_000;
export const DISCONNECTED_GRACE_MS = 3_000;
export const DC_CLOSE_FALLBACK_DELAY_MS = 250;
export const WS_PING_INTERVAL_MS = 4_000;
export const WS_CLOSE_FLUSH_DELAY_MS = 80;
export const DC_KEEPALIVE_INTERVAL_MS = 3_000;
export const DC_SILENCE_CHECK_MS = 9_000;
// 60 Hz no WebRTC direto P2P (latência mínima) e 20 Hz no relay WSS (respeita cota do servidor).
export const DIRECT_MIN_INTERVAL_MS = 1000 / 60;
export const RELAY_MIN_INTERVAL_MS = 1000 / 20;
export const MAX_BUFFERED_BYTES = 64;
export const MAX_POSE_AGE_MS = 250;
export const MAX_TRANSIENT_RETRIES = 3;

const RETRY_BASE_DELAYS_MS = [500, 1_200, 2_400] as const;

// Quadros curtos no DataChannel: 1 B keepalive, 2 B BYE e 2 B gatilho de corte/clique.
export const DC_KEEPALIVE_FRAME = new Uint8Array([0x00]);
export const DC_BYE_FRAME = new Uint8Array([0x01, 0x02]);
export const DC_TRIGGER_DOWN_FRAME = new Uint8Array([0x03, 0x01]);
export const DC_TRIGGER_UP_FRAME = new Uint8Array([0x03, 0x00]);

export function isDcByeFrame(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength !== 2) {
    return false;
  }
  const bytes = new Uint8Array(buffer);
  return bytes[0] === 0x01 && bytes[1] === 0x02;
}

export function decodeDcTriggerFrame(buffer: ArrayBuffer): boolean | null {
  if (buffer.byteLength !== 2) {
    return null;
  }
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== 0x03) {
    return null;
  }
  return bytes[1] === 0x01;
}

export function buildWsUrl(roomId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/ws?room=${encodeURIComponent(roomId)}`;
}

// Soma das 3 tentativas fica dentro da janela de 8 s de tolerância do servidor.
export function backoffDelayMs(attempt: number): number {
  const idx = Math.max(0, Math.min(RETRY_BASE_DELAYS_MS.length - 1, attempt - 1));
  const base = RETRY_BASE_DELAYS_MS[idx] ?? 2_400;
  const jitter = (Math.random() * 0.4 - 0.2) * base;
  return Math.round(base + jitter);
}

export function sendControlJson(ws: WebSocket | null, message: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export function parseRetryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get('Retry-After');
  if (!raw) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

// Transmissor com limite de frequência (60 Hz WebRTC / 20 Hz WSS), teto de buffer e expiração.
export class PoseTransmitter {
  private route: RouteMode = 'none';
  private routeGen = 0;
  private seq = 0;
  private lastSentAt = 0;
  private pendingPose: Quaternion | null = null;
  private pendingPoseAt = 0;
  private flushTimerId: number | null = null;
  private dc: RTCDataChannel | null = null;
  private ws: WebSocket | null = null;

  configure(
    route: RouteMode,
    routeGen: number,
    dc: RTCDataChannel | null,
    ws: WebSocket | null,
  ): void {
    this.clearFlushTimer();
    this.pendingPose = null;
    this.pendingPoseAt = 0;
    if (this.route !== route || this.routeGen !== routeGen) {
      this.seq = 0;
      this.lastSentAt = 0;
    }
    this.route = route;
    this.routeGen = routeGen;
    this.dc = dc;
    this.ws = ws;
  }

  updateChannels(dc: RTCDataChannel | null, ws: WebSocket | null): void {
    this.dc = dc;
    this.ws = ws;
  }

  push(pose: Quaternion): void {
    if (this.route === 'none' || this.routeGen === 0) {
      return;
    }

    const now = performance.now();
    const minInterval = this.route === 'direct' ? DIRECT_MIN_INTERVAL_MS : RELAY_MIN_INTERVAL_MS;
    const elapsed = now - this.lastSentAt;

    if (elapsed >= minInterval && this.trySendNow(pose, now)) {
      this.pendingPose = null;
      this.pendingPoseAt = 0;
      return;
    }

    // Substitui qualquer amostra pendente pela mais recente e registra a hora de captura.
    this.pendingPose = pose;
    this.pendingPoseAt = now;
    const waitMs = Math.max(8, Math.ceil(minInterval - elapsed));
    if (this.flushTimerId === null) {
      this.flushTimerId = window.setTimeout(this.handleFlush, waitMs);
    }
  }

  stop(): void {
    this.clearFlushTimer();
    this.pendingPose = null;
    this.pendingPoseAt = 0;
    this.route = 'none';
    this.routeGen = 0;
    this.dc = null;
    this.ws = null;
  }

  private readonly handleFlush = (): void => {
    this.flushTimerId = null;
    if (!this.pendingPose || this.route === 'none' || this.routeGen === 0) {
      return;
    }

    const now = performance.now();
    // Descarta pose vencida para não reproduzir movimento antigo após congestionamento.
    if (now - this.pendingPoseAt > MAX_POSE_AGE_MS) {
      this.pendingPose = null;
      this.pendingPoseAt = 0;
      return;
    }

    const minInterval = this.route === 'direct' ? DIRECT_MIN_INTERVAL_MS : RELAY_MIN_INTERVAL_MS;
    const elapsed = now - this.lastSentAt;
    if (elapsed < minInterval) {
      this.flushTimerId = window.setTimeout(
        this.handleFlush,
        Math.max(8, Math.ceil(minInterval - elapsed)),
      );
      return;
    }

    if (this.trySendNow(this.pendingPose, now)) {
      this.pendingPose = null;
      this.pendingPoseAt = 0;
    } else if (this.isChannelOpen()) {
      this.flushTimerId = window.setTimeout(this.handleFlush, Math.ceil(minInterval));
    }
  };

  private isChannelOpen(): boolean {
    if (this.route === 'direct') {
      return this.dc !== null && this.dc.readyState === 'open';
    }
    if (this.route === 'relay') {
      return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
    }
    return false;
  }

  private trySendNow(pose: Quaternion, now: number): boolean {
    if (this.route === 'direct') {
      const dc = this.dc;
      if (dc?.readyState !== 'open' || dc.bufferedAmount + POSE_PACKET_LEN > MAX_BUFFERED_BYTES) {
        return false;
      }
      this.seq = (this.seq + 1) >>> 0;
      if (this.seq === 0) {
        this.seq = 1;
      }
      try {
        dc.send(encodePosePacket(this.routeGen, this.seq, pose));
        this.lastSentAt = now;
        return true;
      } catch {
        return false;
      }
    }

    if (this.route === 'relay') {
      const ws = this.ws;
      if (
        ws?.readyState !== WebSocket.OPEN ||
        ws.bufferedAmount + POSE_PACKET_LEN > MAX_BUFFERED_BYTES
      ) {
        return false;
      }
      this.seq = (this.seq + 1) >>> 0;
      if (this.seq === 0) {
        this.seq = 1;
      }
      try {
        ws.send(encodePosePacket(this.routeGen, this.seq, pose));
        this.lastSentAt = now;
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  private clearFlushTimer(): void {
    if (this.flushTimerId !== null) {
      window.clearTimeout(this.flushTimerId);
      this.flushTimerId = null;
    }
  }
}
