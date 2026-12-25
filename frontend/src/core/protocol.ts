export const PROTOCOL_VERSION = 1;
export const PACKET_TYPE_POSE = 1;
export const POSE_PACKET_LEN = 24;
export const NORM_SQ_MIN = 0.95;
export const NORM_SQ_MAX = 1.05;

export type RouteMode = 'none' | 'direct' | 'relay';

export interface Quaternion {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface CreateRoomResponse {
  room_id: string;
  host_secret: string;
  invite_secret: string;
  invite_expires_in_ms: number;
}

export interface RenewInviteResponse {
  invite_secret: string;
  invite_expires_in_ms: number;
}

export type ClientMessage =
  | { type: 'auth_host'; host_secret: string }
  | { type: 'auth_controller'; invite_secret: string }
  | { type: 'auth_controller_resume'; controller_secret: string }
  | { type: 'pair_verify'; code: string }
  | { type: 'pair_resend' }
  | { type: 'pair_cancel' }
  | { type: 'signal_offer'; sdp: string }
  | { type: 'signal_answer'; sdp: string }
  | {
      type: 'signal_ice';
      candidate: string;
      sdp_mid: string | null;
      sdp_m_line_index: number | null;
    }
  | { type: 'relay_request' }
  | { type: 'relay_leave' }
  | { type: 'direct_ready' }
  | { type: 'route_ack'; route_gen: number }
  | { type: 'trigger'; pressed: boolean }
  | { type: 'disconnect' };

export type ServerMessage =
  | {
      type: 'host_ready';
      invite_expires_in_ms: number;
      paired: boolean;
      route: RouteMode;
      route_gen: number;
    }
  | { type: 'pair_request' }
  | { type: 'pair_pending'; code: string; controller_secret: string }
  | { type: 'pair_code_invalid'; remaining_attempts: number }
  | { type: 'pair_code_refreshed'; code: string }
  | { type: 'pair_code_resent' }
  | { type: 'pair_confirmed'; route: RouteMode; route_gen: number }
  | { type: 'pair_rejected'; reason: string }
  | { type: 'invite_expired' }
  | { type: 'signal_offer'; sdp: string }
  | { type: 'signal_answer'; sdp: string }
  | {
      type: 'signal_ice';
      candidate: string;
      sdp_mid: string | null;
      sdp_m_line_index: number | null;
    }
  | { type: 'route_change'; route: RouteMode; route_gen: number }
  | { type: 'relay_queued'; position: number }
  | { type: 'relay_full' }
  | { type: 'relay_turn_warning'; remaining_ms: number }
  | { type: 'relay_turn_ended'; reason?: string }
  | { type: 'session_ended'; reason: string }
  | { type: 'trigger'; pressed: boolean }
  | { type: 'error'; code: string; message: string };

export interface DecodedPose {
  routeGen: number;
  seq: number;
  q: Quaternion;
}

export interface ParsedInvite {
  roomId: string;
  inviteSecret: string;
}

export function encodePosePacket(routeGen: number, seq: number, q: Quaternion): ArrayBuffer {
  const buf = new ArrayBuffer(POSE_PACKET_LEN);
  const view = new DataView(buf);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, PACKET_TYPE_POSE);
  view.setUint16(2, routeGen & 0xffff, true);
  view.setUint32(4, seq >>> 0, true);
  view.setFloat32(8, q.x, true);
  view.setFloat32(12, q.y, true);
  view.setFloat32(16, q.z, true);
  view.setFloat32(20, q.w, true);
  return buf;
}

export function isNewerSeq(seq: number, lastSeq: number | null): boolean {
  if (lastSeq === null) {
    return true;
  }
  const diff = (seq - lastSeq) >>> 0;
  return diff > 0 && diff < 0x80000000;
}

export function decodePosePacket(
  buffer: ArrayBuffer,
  expectedRouteGen: number,
  lastSeq: number | null,
): DecodedPose | null {
  if (buffer.byteLength !== POSE_PACKET_LEN) {
    return null;
  }
  const view = new DataView(buffer);
  const version = view.getUint8(0);
  const packetType = view.getUint8(1);
  if (version !== PROTOCOL_VERSION || packetType !== PACKET_TYPE_POSE) {
    return null;
  }

  const routeGen = view.getUint16(2, true);
  if (routeGen !== expectedRouteGen || routeGen === 0) {
    return null;
  }

  const seq = view.getUint32(4, true);
  if (!isNewerSeq(seq, lastSeq)) {
    return null;
  }

  const x = view.getFloat32(8, true);
  const y = view.getFloat32(12, true);
  const z = view.getFloat32(16, true);
  const w = view.getFloat32(20, true);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(w)) {
    return null;
  }

  const normSq = x * x + y * y + z * z + w * w;
  if (normSq < NORM_SQ_MIN || normSq > NORM_SQ_MAX) {
    return null;
  }

  const invNorm = 1 / Math.sqrt(normSq);
  return {
    routeGen,
    seq,
    q: {
      x: x * invNorm,
      y: y * invNorm,
      z: z * invNorm,
      w: w * invNorm,
    },
  };
}

export function isValidToken(value: string): boolean {
  return value.length >= 16 && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value);
}

// Extrai o par sala/convite de um fragmento "#<roomId>.<inviteSecret>".
export function parseInviteFragment(rawHash: string): ParsedInvite | null {
  const fragment = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const dotIdx = fragment.indexOf('.');
  if (dotIdx <= 0) {
    return null;
  }
  const roomId = fragment.slice(0, dotIdx);
  const inviteSecret = fragment.slice(dotIdx + 1);
  if (!isValidToken(roomId) || !isValidToken(inviteSecret)) {
    return null;
  }
  return { roomId, inviteSecret };
}

// Valida se um QR lido pela câmera pertence à mesma origem e rota do controle.
export function parseInviteUrl(raw: string, expectedOrigin: string): ParsedInvite | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.origin !== expectedOrigin) {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search) {
      return null;
    }
    if (parsed.pathname !== '/c' && parsed.pathname !== '/c/' && parsed.pathname !== '/control') {
      return null;
    }
    return parseInviteFragment(parsed.hash);
  } catch {
    return null;
  }
}

export function parseServerMessage(raw: string): ServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('type' in parsed) ||
      typeof (parsed as { type?: unknown }).type !== 'string'
    ) {
      return null;
    }
    return parsed as ServerMessage;
  } catch {
    return null;
  }
}
