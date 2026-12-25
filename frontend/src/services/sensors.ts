import type { Quaternion } from '../core/protocol';
import {
  buildGravityAlignedBaseInverse,
  computeRelativeQuaternion,
  deviceEulerToQuaternion,
} from '../core/quaternion';

interface DeviceOrientationConstructorWithPermission {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

export type SensorPermissionResult =
  { ok: true } | { ok: false; reason: 'unsupported' | 'denied' | 'error' };

export type SensorStatus = { kind: 'ready' } | { kind: 'no_events' };

const EVENT_WATCHDOG_MS = 2500;

export class OrientationSensor {
  private listening = false;
  private neutralInv: Quaternion | null = null;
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
    this.neutralInv = null;
    this.lastAlpha = null;
    this.receivedValidSample = false;
    this.listening = true;

    window.addEventListener('deviceorientation', this.handleDeviceOrientation, false);
    this.watchdogId = window.setTimeout(this.handleWatchdogTimeout, EVENT_WATCHDOG_MS);
  }

  stop(): void {
    if (this.watchdogId !== null) {
      window.clearTimeout(this.watchdogId);
      this.watchdogId = null;
    }
    if (this.listening) {
      window.removeEventListener('deviceorientation', this.handleDeviceOrientation, false);
      this.listening = false;
    }
    this.onPose = null;
    this.onStatus = null;
    this.neutralInv = null;
    this.lastAlpha = null;
    this.receivedValidSample = false;
  }

  private readonly handleWatchdogTimeout = (): void => {
    this.watchdogId = null;
    if (!this.receivedValidSample && this.listening) {
      this.onStatus?.({ kind: 'no_events' });
    }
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

    // Preserva o último rumo conhecido quando alpha falha pontualmente, evitando saltos.
    let safeAlpha: number;
    if (typeof alpha === 'number' && Number.isFinite(alpha)) {
      this.lastAlpha = alpha;
      safeAlpha = alpha;
    } else if (this.lastAlpha !== null) {
      safeAlpha = this.lastAlpha;
    } else {
      safeAlpha = 0;
    }

    // Usa eixos físicos fixos do aparelho para manter a mira estável mesmo se o iOS girar a tela.
    const world = deviceEulerToQuaternion(safeAlpha, beta, gamma);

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
