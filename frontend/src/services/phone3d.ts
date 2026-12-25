import type { Quaternion } from '../core/protocol';
import { IDENTITY_QUAT, quaternionToCssMatrix3d, slerpQuaternions } from '../core/quaternion';

const SLERP_SPEED = 18;
// Limiar de convergência (< 0,03 grau) para pausar o loop rAF com o aparelho imóvel.
const CONVERGENCE_DOT = 0.99999996;

export class Phone3DAnimator {
  private element: HTMLElement | null = null;
  private rafId: number | null = null;
  private lastTime = 0;
  private displayQuat: Quaternion = IDENTITY_QUAT;
  private targetQuat: Quaternion = IDENTITY_QUAT;

  start(element: HTMLElement, initialPose: Quaternion): void {
    this.stop();
    this.element = element;
    this.displayQuat = initialPose;
    this.targetQuat = initialPose;
    this.lastTime = performance.now();
    this.applyTransform();
  }

  setTarget(pose: Quaternion): void {
    this.targetQuat = pose;
    if (!this.element || this.rafId !== null) {
      return;
    }
    const dot = Math.abs(
      this.displayQuat.x * pose.x +
        this.displayQuat.y * pose.y +
        this.displayQuat.z * pose.z +
        this.displayQuat.w * pose.w,
    );
    if (dot < CONVERGENCE_DOT) {
      this.lastTime = performance.now();
      this.rafId = window.requestAnimationFrame(this.handleFrame);
    }
  }

  freeze(): void {
    this.targetQuat = this.displayQuat;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  stop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.element = null;
  }

  private readonly handleFrame = (now: number): void => {
    if (!this.element) {
      this.rafId = null;
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
    this.lastTime = now;

    const dot = Math.abs(
      this.displayQuat.x * this.targetQuat.x +
        this.displayQuat.y * this.targetQuat.y +
        this.displayQuat.z * this.targetQuat.z +
        this.displayQuat.w * this.targetQuat.w,
    );

    if (dot >= CONVERGENCE_DOT) {
      this.displayQuat = this.targetQuat;
      this.applyTransform();
      this.rafId = null;
      return;
    }

    const alpha = 1 - Math.exp(-SLERP_SPEED * dt);
    this.displayQuat = slerpQuaternions(this.displayQuat, this.targetQuat, alpha);
    this.applyTransform();

    this.rafId = window.requestAnimationFrame(this.handleFrame);
  };

  private applyTransform(): void {
    if (this.element) {
      this.element.style.transform = quaternionToCssMatrix3d(this.displayQuat);
    }
  }
}
