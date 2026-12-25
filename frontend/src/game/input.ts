import type { Quaternion } from '../core/protocol';
import {
  conjugateQuaternion,
  multiplyQuaternions,
  normalizeQuaternion,
  rotateVectorByQuaternion,
} from '../core/quaternion';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export type SensitivityPreset = 'low' | 'normal' | 'fast';

interface SensitivityProfile {
  /** Ângulo horizontal (centro -> borda) em graus na velocidade base. */
  horizontalHalfDeg: number;
  /** Ângulo vertical (centro -> borda) em graus — menor que o horizontal pela ergonomia do punho. */
  verticalHalfDeg: number;
  /** Ganho suave em movimentos rápidos para cobrir a tela sem torcer a mão. */
  fastAccelGain: number;
}

const SENSITIVITY_PROFILES: Record<SensitivityPreset, SensitivityProfile> = {
  low: { horizontalHalfDeg: 22, verticalHalfDeg: 13, fastAccelGain: 1.3 },
  normal: { horizontalHalfDeg: 16, verticalHalfDeg: 9.5, fastAccelGain: 1.42 },
  fast: { horizontalHalfDeg: 12.5, verticalHalfDeg: 7.5, fastAccelGain: 1.52 },
};

const LOGICAL_HALF_W = 800;
const LOGICAL_HALF_H = 450;

const MIN_TRIGGER_SLICE_STEP_PX = 1.5;
const MAX_SAMPLE_GAP_MS = 160;
const TELEPORT_JUMP_DEG = 48;
const VELOCITY_WINDOW_MS = 55;

// Tightening elimina tremor em repouso; decaying smoothing filtra só em baixa velocidade (zero lag ao cortar).
const TIGHTEN_LOW_DEG_PER_SEC = 1.8;
const TIGHTEN_HIGH_DEG_PER_SEC = 8.0;
const SMOOTH_DECAY_LOW_DEG_PER_SEC = 4.0;
const SMOOTH_DECAY_HIGH_DEG_PER_SEC = 24.0;
const ACCEL_START_DEG_PER_SEC = 34;
const ACCEL_FULL_DEG_PER_SEC = 135;

export interface PointerSample {
  /** Coordenada normalizada [-1, 1] no eixo horizontal (-1 esquerda, +1 direita). */
  nx: number;
  /** Coordenada normalizada [-1, 1] no eixo vertical (-1 topo, +1 base). */
  ny: number;
  /** Velocidade escalar em graus/s equivalentes na janela móvel. */
  speedDegPerSec: number;
  /** Verdadeiro quando o botão de corte no iPhone está pressionado. */
  triggerPressed: boolean;
  /** Verdadeiro quando o gesto está efetivamente cortando (botão segurado + movimento). */
  slashing: boolean;
  /** Verdadeiro quando o traço desde o ponto anterior deve ser interrompido. */
  segmentBreak: boolean;
  /** Instante monotônico em ms. */
  timestampMs: number;
}

export interface PlayerSpaceDelta {
  /** Giro horizontal (+direita, -esquerda) em radianos projetado na gravidade real. */
  yawRad: number;
  /** Inclinação vertical local (+cima, -baixo) em radianos. */
  pitchRad: number;
  /** Ângulo total percorrido no passo em radianos. */
  stepRad: number;
}

// Deslocamento incremental no padrão Player Space:
// horizontal projetado na gravidade real + vertical em pitch local puro, sem "frente" fixa.
export function computePlayerSpaceDelta(
  prevWorld: Quaternion,
  currWorld: Quaternion,
): PlayerSpaceDelta {
  let dq = normalizeQuaternion(multiplyQuaternions(conjugateQuaternion(prevWorld), currWorld));
  if (dq.w < 0) {
    dq = { x: -dq.x, y: -dq.y, z: -dq.z, w: -dq.w };
  }

  const vLen = Math.hypot(dq.x, dq.y, dq.z);
  const stepRad = vLen > 1e-8 ? 2 * Math.atan2(vLen, dq.w) : 0;
  if (stepRad < 1e-7) {
    return { yawRad: 0, pitchRad: 0, stepRad: 0 };
  }

  const scale = stepRad / vLen;
  const wx = dq.x * scale;
  const wy = dq.y * scale;
  const wz = dq.z * scale;

  const localUp = rotateVectorByQuaternion(conjugateQuaternion(currWorld), { x: 0, y: 1, z: 0 });
  const yzLen = Math.hypot(localUp.y, localUp.z);
  const upY = yzLen > 0.2 ? localUp.y / yzLen : localUp.y;
  const upZ = yzLen > 0.2 ? localUp.z / yzLen : localUp.z;

  const worldYaw = wy * upY + wz * upZ;

  return {
    yawRad: -worldYaw,
    pitchRad: wx,
    stepRad,
  };
}

interface VelocitySample {
  x: number;
  y: number;
  t: number;
}

class RollingVelocityMeter {
  private samples: VelocitySample[] = [];

  reset(x?: number, y?: number, t?: number): void {
    if (x !== undefined && y !== undefined && t !== undefined) {
      this.samples = [{ x, y, t }];
    } else {
      this.samples = [];
    }
  }

  push(x: number, y: number, t: number): { speedPxPerSec: number; stepPx: number } {
    const prev = this.samples.length > 0 ? this.samples[this.samples.length - 1] : undefined;
    const stepPx = prev ? Math.hypot(x - prev.x, y - prev.y) : 0;
    this.samples.push({ x, y, t });

    while (this.samples.length > 2) {
      const oldest = this.samples[0];
      if (!oldest || t - oldest.t <= VELOCITY_WINDOW_MS) {
        break;
      }
      this.samples.shift();
    }

    const first = this.samples[0];
    if (!first || this.samples.length < 2) {
      return { speedPxPerSec: 0, stepPx };
    }

    let totalDist = 0;
    for (let i = 1; i < this.samples.length; i += 1) {
      const a = this.samples[i - 1];
      const b = this.samples[i];
      if (a && b) {
        totalDist += Math.hypot(b.x - a.x, b.y - a.y);
      }
    }
    const spanSec = Math.max(0.016, (t - first.t) / 1000);
    return { speedPxPerSec: totalDist / spanSec, stepPx };
  }
}

export class GameInputTracker {
  private preset: SensitivityPreset = 'normal';

  private cursorX = 0;
  private cursorY = 0;
  private smoothedX = 0;
  private smoothedY = 0;

  private lastQuat: Quaternion | null = null;
  private lastSampleMs = 0;
  private triggerPressed = false;
  private pendingBreak = true;

  private readonly velocity = new RollingVelocityMeter();

  getSensitivity(): SensitivityPreset {
    return this.preset;
  }

  setSensitivity(next: SensitivityPreset): void {
    this.preset = next;
  }

  setRemoteTrigger(pressed: boolean, nowMs: number): PointerSample {
    const changed = this.triggerPressed !== pressed;
    this.triggerPressed = pressed;
    if (changed) {
      this.pendingBreak = true;
      this.velocity.reset(this.smoothedX * LOGICAL_HALF_W, this.smoothedY * LOGICAL_HALF_H, nowMs);
    }
    return {
      nx: this.smoothedX,
      ny: this.smoothedY,
      speedDegPerSec: 0,
      triggerPressed: pressed,
      slashing: false,
      segmentBreak: changed,
      timestampMs: nowMs,
    };
  }

  breakStroke(): void {
    this.triggerPressed = false;
    this.pendingBreak = true;
    this.velocity.reset();
  }

  pushPose(rawQuat: Quaternion, nowMs: number): PointerSample {
    const q = normalizeQuaternion(rawQuat);
    const dtMs = this.lastSampleMs > 0 ? nowMs - this.lastSampleMs : 0;
    const dtSec = Math.max(0.008, Math.min(0.1, dtMs > 0 ? dtMs / 1000 : 1 / 60));

    let segmentBreak =
      this.pendingBreak || !this.lastQuat || dtMs === 0 || dtMs > MAX_SAMPLE_GAP_MS;

    const profile = SENSITIVITY_PROFILES[this.preset];
    const hHalfRad = profile.horizontalHalfDeg * DEG_TO_RAD;
    const vHalfRad = profile.verticalHalfDeg * DEG_TO_RAD;

    let angularSpeedDeg = 0;

    if (this.lastQuat && !segmentBreak) {
      const delta = computePlayerSpaceDelta(this.lastQuat, q);
      const stepDeg = delta.stepRad * RAD_TO_DEG;

      if (stepDeg >= TELEPORT_JUMP_DEG) {
        this.cursorX = 0;
        this.cursorY = 0;
        this.smoothedX = 0;
        this.smoothedY = 0;
        this.velocity.reset(0, 0, nowMs);
        segmentBreak = true;
      } else {
        angularSpeedDeg = Math.hypot(delta.yawRad, delta.pitchRad) * (RAD_TO_DEG / dtSec);

        let gain = 1;
        if (angularSpeedDeg < TIGHTEN_LOW_DEG_PER_SEC) {
          gain = 0;
        } else if (angularSpeedDeg < TIGHTEN_HIGH_DEG_PER_SEC) {
          const t =
            (angularSpeedDeg - TIGHTEN_LOW_DEG_PER_SEC) /
            (TIGHTEN_HIGH_DEG_PER_SEC - TIGHTEN_LOW_DEG_PER_SEC);
          gain = t * t * (3 - 2 * t);
        } else if (angularSpeedDeg > ACCEL_START_DEG_PER_SEC) {
          const t = clamp(
            (angularSpeedDeg - ACCEL_START_DEG_PER_SEC) /
              (ACCEL_FULL_DEG_PER_SEC - ACCEL_START_DEG_PER_SEC),
            0,
            1,
          );
          gain = 1 + (profile.fastAccelGain - 1) * t;
        }

        this.cursorX = clamp(this.cursorX + (delta.yawRad / hHalfRad) * gain, -1, 1);
        this.cursorY = clamp(this.cursorY - (delta.pitchRad / vHalfRad) * gain, -1, 1);
      }
    }

    if (segmentBreak) {
      this.smoothedX = this.cursorX;
      this.smoothedY = this.cursorY;
      this.velocity.reset(this.smoothedX * LOGICAL_HALF_W, this.smoothedY * LOGICAL_HALF_H, nowMs);
    } else {
      const decayT = clamp(
        (angularSpeedDeg - SMOOTH_DECAY_LOW_DEG_PER_SEC) /
          (SMOOTH_DECAY_HIGH_DEG_PER_SEC - SMOOTH_DECAY_LOW_DEG_PER_SEC),
        0,
        1,
      );
      const lowSpeedAlpha = 1 - Math.exp(-16 * dtSec);
      const alpha = lowSpeedAlpha + (1 - lowSpeedAlpha) * decayT;
      this.smoothedX = clamp(this.smoothedX + (this.cursorX - this.smoothedX) * alpha, -1, 1);
      this.smoothedY = clamp(this.smoothedY + (this.cursorY - this.smoothedY) * alpha, -1, 1);
    }

    const vel = segmentBreak
      ? { speedPxPerSec: 0, stepPx: 0 }
      : this.velocity.push(this.smoothedX * LOGICAL_HALF_W, this.smoothedY * LOGICAL_HALF_H, nowMs);

    const speedDegPerSec = (vel.speedPxPerSec / LOGICAL_HALF_W) * profile.horizontalHalfDeg;
    const slashing =
      this.triggerPressed &&
      !segmentBreak &&
      (vel.stepPx >= MIN_TRIGGER_SLICE_STEP_PX || vel.speedPxPerSec >= 30);

    this.lastQuat = q;
    this.lastSampleMs = nowMs;
    this.pendingBreak = false;

    return {
      nx: this.smoothedX,
      ny: this.smoothedY,
      speedDegPerSec,
      triggerPressed: this.triggerPressed,
      slashing,
      segmentBreak,
      timestampMs: nowMs,
    };
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
