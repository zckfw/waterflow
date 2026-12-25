import { useEffect, useRef } from 'react';
import type { Quaternion } from '../core/protocol';
import type { Phone3DAnimator } from '../services/phone3d';

interface PhoneBox3DProps {
  animator: Phone3DAnimator;
  initialPose: Quaternion;
}

export function PhoneBox3D({ animator, initialPose }: PhoneBox3DProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) {
      return;
    }
    animator.start(el, initialPose);
    return () => {
      animator.stop();
    };
  }, [animator, initialPose]);

  return (
    <div className="scene-stage" role="img" aria-label="3D phone model controlled by iPhone">
      <div className="phone-box" ref={boxRef}>
        <div className="phone-face phone-front">
          <div className="phone-earpiece" />
          <div className="phone-screen" />
        </div>
        <div className="phone-face phone-back">
          <div className="phone-camera-island">
            <span className="phone-lens" />
            <span className="phone-lens" />
          </div>
        </div>
        <div className="phone-face phone-top" />
        <div className="phone-face phone-bottom">
          <span className="phone-port" />
        </div>
        <div className="phone-face phone-left" />
        <div className="phone-face phone-right" />
      </div>
    </div>
  );
}
