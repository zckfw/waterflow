import type { Quaternion } from '../core/protocol';
import {
  IDENTITY_QUAT,
  quaternionToCssMatrix3d,
  slerpQuaternions,
} from '../core/quaternion';

const SLERP_SPEED = 18;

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
    this.rafId = window.requestAnimationFrame(this.handleFrame);
  }

  setTarget(pose: Quaternion): void {
    this.targetQuat = pose;
  }

  freeze(): void {
    this.targetQuat = this.displayQuat;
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
