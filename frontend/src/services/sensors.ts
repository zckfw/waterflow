import type { Quaternion } from '../core/protocol';
import {
  buildGravityAlignedBaseInverse,
  computeRelativeQuaternion,
  readScreenAngle,
  toCorrectedWorldQuaternion,
} from '../core/quaternion';

interface DeviceOrientationConstructorWithPermission {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

export type SensorPermissionResult =
  { ok: true } | { ok: false; reason: 'unsupported' | 'denied' | 'error' };

export type SensorStatus =
  { kind: 'ready' } | { kind: 'no_events' } | { kind: 'recalibrated_rotation' };

const EVENT_WATCHDOG_MS = 2500;

export class OrientationSensor {
  private listening = false;
  private screenAngle = readScreenAngle();
  private neutralInv: Quaternion | null = null;
  private lastWorld: Quaternion | null = null;
  private lastAlpha: number | null = null;
  private receivedValidSample = false;
  private watchdogId: number | null = null;
  private onPose: ((q: Quaternion) => void) | null = null;
  private onStatus: ((status: SensorStatus) => void) | null = null;

  // Deve ser chamado diretamente no gesto do usuário antes de qualquer chamada de rede.
  async requestPermissionFromGesture(): Promise<SensorPermissionResult> {
    if (typeof window === 'undefined' || typeof window.DeviceOrientationEvent === 'undefined') {
      return { ok: false, reason: 'unsupported' };
    }

    const ctor =
      window.DeviceOrientationEvent as unknown as DeviceOrientationConstructorWithPermission;
    if (typeof ctor.requestPermission !== 'function') {
      return { ok: true };
    }

    try {
      const outcome = await ctor.requestPermission();
      if (outcome === 'granted') {
        return { ok: true };
      }
      return { ok: false, reason: 'denied' };
    } catch {
      return { ok: false, reason: 'error' };
    }
  }

  start(onPose: (q: Quaternion) => void, onStatus: (status: SensorStatus) => void): void {
    this.stop();
    this.onPose = onPose;
    this.onStatus = onStatus;
    this.screenAngle = readScreenAngle();
    this.neutralInv = null;
    this.lastWorld = null;
    this.lastAlpha = null;
    this.receivedValidSample = false;
    this.listening = true;

    window.addEventListener('deviceorientation', this.handleDeviceOrientation, false);
    if (window.screen?.orientation) {
      window.screen.orientation.addEventListener('change', this.handleScreenOrientationChange);
    } else {
      window.addEventListener('orientationchange', this.handleScreenOrientationChange);
    }

    this.watchdogId = window.setTimeout(this.handleWatchdogTimeout, EVENT_WATCHDOG_MS);
  }

  recalibrate(): void {
    if (this.lastWorld) {
      // Realinha apenas o rumo horizontal (yaw), mantendo o ângulo real de inclinação (gravidade).
      this.neutralInv = buildGravityAlignedBaseInverse(this.lastWorld);
      this.onPose?.(computeRelativeQuaternion(this.neutralInv, this.lastWorld));
    } else {
      this.neutralInv = null;
    }
  }

  stop(): void {
    if (this.watchdogId !== null) {
      window.clearTimeout(this.watchdogId);
      this.watchdogId = null;
    }
    if (this.listening) {
      window.removeEventListener('deviceorientation', this.handleDeviceOrientation, false);
      if (window.screen?.orientation) {
        window.screen.orientation.removeEventListener('change', this.handleScreenOrientationChange);
      } else {
        window.removeEventListener('orientationchange', this.handleScreenOrientationChange);
      }
      this.listening = false;
    }
    this.onPose = null;
    this.onStatus = null;
    this.neutralInv = null;
    this.lastWorld = null;
    this.lastAlpha = null;
    this.receivedValidSample = false;
  }

  private readonly handleWatchdogTimeout = (): void => {
    this.watchdogId = null;
    if (!this.receivedValidSample && this.listening) {
      this.onStatus?.({ kind: 'no_events' });
    }
  };

  private readonly handleScreenOrientationChange = (): void => {
    const nextAngle = readScreenAngle();
    if (nextAngle === this.screenAngle) {
      return;
    }
    this.screenAngle = nextAngle;
    // Limpa neutro e última pose na base antiga para exigir amostra nova na orientação atual.
    this.neutralInv = null;
    this.lastWorld = null;
    this.onStatus?.({ kind: 'recalibrated_rotation' });
  };

  private readonly handleDeviceOrientation = (event: DeviceOrientationEvent): void => {
    if (!this.listening) {
      return;
    }
    const { alpha, beta, gamma } = event;
    if (
      typeof beta !== 'number' ||
      typeof gamma !== 'number' ||
      !Number.isFinite(beta) ||
      !Number.isFinite(gamma)
    ) {
      return;
    }

    // Preserva o último rumo conhecido quando alpha falha pontualmente, evitando salto brusco.
    let safeAlpha: number;
    if (typeof alpha === 'number' && Number.isFinite(alpha)) {
      this.lastAlpha = alpha;
      safeAlpha = alpha;
    } else if (this.lastAlpha !== null) {
      safeAlpha = this.lastAlpha;
    } else {
      safeAlpha = 0;
    }

    const world = toCorrectedWorldQuaternion(safeAlpha, beta, gamma, this.screenAngle);
    this.lastWorld = world;

    if (!this.receivedValidSample) {
      this.receivedValidSample = true;
      if (this.watchdogId !== null) {
        window.clearTimeout(this.watchdogId);
        this.watchdogId = null;
      }
      this.onStatus?.({ kind: 'ready' });
    }

    if (!this.neutralInv) {
      this.neutralInv = buildGravityAlignedBaseInverse(world);
    }

    const aligned = computeRelativeQuaternion(this.neutralInv, world);
    this.onPose?.(aligned);
  };
}
