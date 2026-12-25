import type { ClientMessage, Quaternion, RouteMode } from '../core/protocol';
import { encodePosePacket } from '../core/protocol';

export const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
};

export const DIRECT_FALLBACK_TIMEOUT_MS = 6_000;
export const DISCONNECTED_GRACE_MS = 3_000;
export const WS_PING_INTERVAL_MS = 4_000;
export const DC_KEEPALIVE_INTERVAL_MS = 3_000;
export const DC_SILENCE_CHECK_MS = 9_000;
export const DIRECT_MIN_INTERVAL_MS = 1000 / 30;
export const RELAY_MIN_INTERVAL_MS = 1000 / 20;
export const MAX_BUFFERED_BYTES = 64;
export const MAX_TRANSIENT_RETRIES = 3;

export function buildWsUrl(roomId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/ws?room=${encodeURIComponent(roomId)}`;
}

export function backoffDelayMs(attempt: number): number {
  const base = 1_000 * Math.pow(2, Math.max(0, attempt - 1));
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

/**
 * Rate-limited latest-wins pose transmitter.
 * Caps sending at 30 Hz (WebRTC DataChannel) or 20 Hz (WSS relay).
 * Under congestion (bufferedAmount > 64 B), overwrites the pending pose
 * without queueing stale motions.
 */
export class PoseTransmitter {
  private route: RouteMode = 'none';
  private routeGen = 0;
  private seq = 0;
  private lastSentAt = 0;
  private pendingPose: Quaternion | null = null;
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
      return;
    }

    // Drop any previous unsent sample and keep only the latest pose.
    this.pendingPose = pose;
    const waitMs = Math.max(8, Math.ceil(minInterval - elapsed));
    if (this.flushTimerId === null) {
      this.flushTimerId = window.setTimeout(this.handleFlush, waitMs);
    }
  }

  stop(): void {
    this.clearFlushTimer();
    this.pendingPose = null;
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
    } else if (this.isChannelOpen()) {
      // Backpressure active; retry shortly with whichever latest pose is stored.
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
      if (!this.dc || this.dc.readyState !== 'open') {
        return false;
      }
      if (this.dc.bufferedAmount > MAX_BUFFERED_BYTES) {
        return false;
      }
      this.seq = (this.seq + 1) >>> 0;
      if (this.seq === 0) {
        this.seq = 1;
      }
      try {
        this.dc.send(encodePosePacket(this.routeGen, this.seq, pose));
        this.lastSentAt = now;
        return true;
      } catch {
        return false;
      }
    }

    if (this.route === 'relay') {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return false;
      }
      if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        return false;
      }
      this.seq = (this.seq + 1) >>> 0;
      if (this.seq === 0) {
        this.seq = 1;
      }
      try {
        this.ws.send(encodePosePacket(this.routeGen, this.seq, pose));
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
