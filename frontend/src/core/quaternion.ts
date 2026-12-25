import type { Quaternion } from './protocol';

const DEG_TO_RAD = Math.PI / 180;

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

export function screenAngleToQuaternion(screenAngleDeg: number): Quaternion {
  const halfAngle = -screenAngleDeg * DEG_TO_RAD * 0.5;
  return {
    x: 0,
    y: 0,
    z: Math.sin(halfAngle),
    w: Math.cos(halfAngle),
  };
}

export function toCorrectedWorldQuaternion(
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
  screenAngleDeg: number,
): Quaternion {
  const qDevice = deviceEulerToQuaternion(alphaDeg, betaDeg, gammaDeg);
  const qScreen = screenAngleToQuaternion(screenAngleDeg);
  return normalizeQuaternion(multiplyQuaternions(qDevice, qScreen));
}

// Rotação fixa Rx(-90°) que alinha o referencial da Terra (Z para cima) ao referencial da tela (Y para cima).
const SQRT1_2 = Math.SQRT1_2;
const EARTH_TO_SCREEN_QUAT: Quaternion = { x: -SQRT1_2, y: 0, z: 0, w: SQRT1_2 };

// Extrai apenas o rumo horizontal (yaw em torno de +Z da Terra) sem singularidade,
// funcionando com o celular em pé, inclinado a 60°, de lado, deitado ou virado para baixo.
export function extractWorldYawRad(world: Quaternion): number {
  const { x, y, z, w } = world;
  // Coluna 2 (topo do aparelho +Y_d no referencial da Terra) e Coluna 3 (normal da tela +Z_d).
  const vyX = 2 * (x * y - w * z);
  const vyY = 1 - 2 * (x * x + z * z);

  const vzX = 2 * (x * z + w * y);
  const vzY = 2 * (y * z - w * x);
  const vzZ = 1 - 2 * (x * x + y * y);

  const horizZ = Math.hypot(vzX, vzY);
  if (horizZ >= 0.35) {
    // Quando a tela não está quase horizontal, -vZ aponta para a frente do usuário (+Y da Terra).
    return Math.atan2(vzX, -vzY);
  }
  // Quando o aparelho está quase deitado (para cima ou para baixo), o eixo do topo (+vY / -vY) define o rumo.
  const sign = vzZ >= 0 ? 1 : -1;
  return Math.atan2(-sign * vyX, sign * vyY);
}

// Constrói a inversa de alinhamento apenas em yaw (Rx(-90°) * Rz(-yaw0)),
// preservando a inclinação física real (pitch e roll relativos à gravidade).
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

export function slerpQuaternions(a: Quaternion, b: Quaternion, t: number): Quaternion {
  const clampedT = Math.max(0, Math.min(1, t));
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let bw = b.w;

  // Garante o menor arco para evitar giro completo de 360 graus.
  let dot = a.x * bx + a.y * by + a.z * bz + a.w * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }

  if (dot > 0.9995) {
    return normalizeQuaternion({
      x: a.x + clampedT * (bx - a.x),
      y: a.y + clampedT * (by - a.y),
      z: a.z + clampedT * (bz - a.z),
      w: a.w + clampedT * (bw - a.w),
    });
  }

  const theta0 = Math.acos(Math.min(1, dot));
  const sinTheta0 = Math.sin(theta0);
  const theta = theta0 * clampedT;
  const s0 = Math.sin(theta0 - theta) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;

  return normalizeQuaternion({
    x: a.x * s0 + bx * s1,
    y: a.y * s0 + by * s1,
    z: a.z * s0 + bz * s1,
    w: a.w * s0 + bw * s1,
  });
}

// Converte quaternion do eixo do dispositivo (Y para cima) para CSS 3D (Y para baixo).
export function quaternionToCssMatrix3d(q: Quaternion): string {
  const x = -q.x;
  const y = q.y;
  const z = -q.z;
  const w = q.w;

  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  const m11 = 1 - 2 * (yy + zz);
  const m12 = 2 * (xy - wz);
  const m13 = 2 * (xz + wy);

  const m21 = 2 * (xy + wz);
  const m22 = 1 - 2 * (xx + zz);
  const m23 = 2 * (yz - wx);

  const m31 = 2 * (xz - wy);
  const m32 = 2 * (yz + wx);
  const m33 = 1 - 2 * (xx + yy);

  return `matrix3d(${m11.toFixed(6)},${m21.toFixed(6)},${m31.toFixed(6)},0,${m12.toFixed(6)},${m22.toFixed(6)},${m32.toFixed(6)},0,${m13.toFixed(6)},${m23.toFixed(6)},${m33.toFixed(6)},0,0,0,0,1)`;
}

export function readScreenAngle(): number {
  if (typeof window === 'undefined') {
    return 0;
  }
  const screenAngle = window.screen?.orientation?.angle;
  if (typeof screenAngle === 'number' && Number.isFinite(screenAngle)) {
    return ((screenAngle % 360) + 360) % 360;
  }
  const legacyWindow = window as Window & { orientation?: number };
  if (typeof legacyWindow.orientation === 'number' && Number.isFinite(legacyWindow.orientation)) {
    return ((legacyWindow.orientation % 360) + 360) % 360;
  }
  return 0;
}
