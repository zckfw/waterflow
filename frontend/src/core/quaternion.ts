import type { Quaternion } from './protocol';

const DEG_TO_RAD = Math.PI / 180;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export const IDENTITY_QUAT: Quaternion = { x: 0, y: 0, z: 0, w: 1 };

export function normalizeQuaternion(q: Quaternion): Quaternion {
  const lenSq = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w;
  if (!Number.isFinite(lenSq) || lenSq < 1e-12) {
    return IDENTITY_QUAT;
  }
  const invLen = 1 / Math.sqrt(lenSq);
  return {
    x: q.x * invLen,
    y: q.y * invLen,
    z: q.z * invLen,
    w: q.w * invLen,
  };
}

export function conjugateQuaternion(q: Quaternion): Quaternion {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

export function multiplyQuaternions(a: Quaternion, b: Quaternion): Quaternion {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

// Rotaciona um vetor 3D pelo quaternion unitário q (q * v * q^-1).
export function rotateVectorByQuaternion(q: Quaternion, v: Vec3): Vec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

// Conversão Euler intrínseca Z-X'-Y'' (alpha, beta, gamma) conforme especificação W3C.
export function deviceEulerToQuaternion(
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
): Quaternion {
  const halfZ = alphaDeg * DEG_TO_RAD * 0.5;
  const halfX = betaDeg * DEG_TO_RAD * 0.5;
  const halfY = gammaDeg * DEG_TO_RAD * 0.5;

  const cz = Math.cos(halfZ);
  const sz = Math.sin(halfZ);
  const cx = Math.cos(halfX);
  const sx = Math.sin(halfX);
  const cy = Math.cos(halfY);
  const sy = Math.sin(halfY);

  return normalizeQuaternion({
    x: cz * sx * cy - sz * cx * sy,
    y: cz * cx * sy + sz * sx * cy,
    z: sz * cx * cy + cz * sx * sy,
    w: cz * cx * cy - sz * sx * sy,
  });
}

// Rotação fixa Rx(-90°) que alinha o eixo vertical da Terra (+Z) ao eixo +Y do espaço de jogo.
const SQRT1_2 = Math.SQRT1_2;
const EARTH_TO_SCREEN_QUAT: Quaternion = { x: -SQRT1_2, y: 0, z: 0, w: SQRT1_2 };

// Extrai o rumo horizontal (yaw em torno de +Z da Terra) de forma contínua, sem saltos de 180°.
export function extractWorldYawRad(world: Quaternion): number {
  const { x, y, z, w } = world;
  const vyX = 2 * (x * y - w * z);
  const vyY = 1 - 2 * (x * x + z * z);
  const vyZ = 2 * (y * z + w * x);

  const vzX = 2 * (x * z + w * y);
  const vzY = 2 * (y * z - w * x);
  const vzZ = 1 - 2 * (x * x + y * y);

  const wTop = Math.max(0, vzZ);
  const wBack = Math.max(0, vyZ);
  const fx = vyX * wTop - vzX * wBack;
  const fy = vyY * wTop - vzY * wBack;
  if (Math.hypot(fx, fy) >= 0.15) {
    return Math.atan2(-fx, fy);
  }
  if (Math.hypot(vyX, vyY) >= 0.15) {
    const sign = vzZ >= 0 ? 1 : -1;
    return Math.atan2(-sign * vyX, sign * vyY);
  }
  return Math.atan2(vzX, -vzY);
}

// Alinha o rumo horizontal inicial preservando a direção real da gravidade (+Y).
export function buildGravityAlignedBaseInverse(world: Quaternion): Quaternion {
  const yawRad = extractWorldYawRad(world);
  const halfNegYaw = -yawRad * 0.5;
  const invYaw: Quaternion = {
    x: 0,
    y: 0,
    z: Math.sin(halfNegYaw),
    w: Math.cos(halfNegYaw),
  };
  return normalizeQuaternion(multiplyQuaternions(EARTH_TO_SCREEN_QUAT, invYaw));
}

export function computeRelativeQuaternion(
  neutralInverse: Quaternion,
  currentWorld: Quaternion,
): Quaternion {
  return normalizeQuaternion(multiplyQuaternions(neutralInverse, currentWorld));
}
