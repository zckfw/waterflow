import {
  type ButtonHTMLAttributes,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
} from 'react';
import { renderGlassRim } from './rimRenderer';
import {
  detectGlassTier,
  FACE_TOKENS,
  type GlassTier,
  prefersReducedMotion,
  recommendedDprCap,
  rubberBand,
  stepSpring,
} from './runtime';

export type GlassButtonVariant = 'secondary' | 'primary' | 'clear';

export interface GlassButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: GlassButtonVariant;
  radius?: number;
  pull?: boolean;
  tier?: GlassTier;
  children?: ReactNode;
}

const RIM_SPECS = {
  secondary: { rimTint: [1, 1, 1] as const, shineMul: 1.0, sheenMul: 1.0, glowPeak: 0.22 },
  primary: { rimTint: [0.88, 0.96, 1] as const, shineMul: 1.28, sheenMul: 1.2, glowPeak: 0.28 },
  clear: { rimTint: [1, 1, 1] as const, shineMul: 1.05, sheenMul: 1.0, glowPeak: 0.2 },
} as const;

// Botão de vidro óptico com borda especular squircle, brilho radial de toque (GLOW) e mola analítica.
export function GlassButton({
  variant = 'secondary',
  radius = 999,
  pull = true,
  tier: forcedTier,
  type = 'button',
  disabled,
  className,
  children,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onPointerLeave,
  ...rest
}: GlassButtonProps) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const tier = forcedTier ?? detectGlassTier();
  const reduced = prefersReducedMotion();

  const animRef = useRef({
    sx: { x: 1, v: 0 },
    sy: { x: 1, v: 0 },
    tx: { x: 0, v: 0 },
    ty: { x: 0, v: 0 },
    lx: { x: -0.52, v: 0 },
    ly: { x: -0.85, v: 0 },
    follow: { x: 0, v: 0 },
    glow: { x: 0, v: 0 },
    goal: { sx: 1, sy: 1, tx: 0, ty: 0, lx: -0.52, ly: -0.85, follow: 0, glow: 0 },
    width: 0,
    height: 0,
    glowX: 0,
    glowY: 0,
    pressing: false,
    pointerId: -1,
    originX: 0,
    originY: 0,
    rafId: 0,
    lastTs: 0,
  });

  const paintRef = useRef<() => void>(() => {});
  paintRef.current = () => {
    const canvas = canvasRef.current;
    const a = animRef.current;
    if (!canvas || tier === 'css' || a.width < 4 || a.height < 4) {
      return;
    }
    const spec = RIM_SPECS[variant];
    const base = FACE_TOKENS.hybridDark;
    const dpr = Math.min(window.devicePixelRatio || 1, recommendedDprCap(tier));

    renderGlassRim(
      canvas,
      {
        width: a.width,
        height: a.height,
        radius: Math.min(radius, Math.min(a.width, a.height) * 0.5),
        dpr,
        shine: Math.min(0.62, base.shine * spec.shineMul),
        sheen: base.sheen * spec.sheenMul,
        hairline: base.hairline,
        lightX: a.lx.x,
        lightY: a.ly.x,
        follow: a.follow.x,
        glowX: a.glowX,
        glowY: a.glowY,
        glowRadius: Math.max(a.width, a.height) * 0.52,
        glowStrength: Math.max(0, a.glow.x),
        rimTint: spec.rimTint,
      },
      tier,
    );
  };

  const applyTransform = () => {
    const el = btnRef.current;
    if (!el) {
      return;
    }
    const a = animRef.current;
    const isIdentity =
      Math.abs(a.sx.x - 1) < 0.0006 &&
      Math.abs(a.sy.x - 1) < 0.0006 &&
      Math.abs(a.tx.x) < 0.05 &&
      Math.abs(a.ty.x) < 0.05;
    if (isIdentity) {
      el.style.removeProperty('scale');
      el.style.removeProperty('translate');
    } else {
      el.style.scale = `${a.sx.x.toFixed(4)} ${a.sy.x.toFixed(4)}`;
      el.style.translate = `${a.tx.x.toFixed(2)}px ${a.ty.x.toFixed(2)}px`;
    }
  };

  const startLoop = () => {
    const a = animRef.current;
    if (a.rafId || reduced) {
      return;
    }
    a.lastTs = performance.now();
    const tick = (ts: number) => {
      a.rafId = 0;
      const dt = (ts - a.lastTs) / 1000;
      a.lastTs = ts;
      const physCfg = a.pressing ? { omega: 24, zeta: 0.78 } : { omega: 17, zeta: 0.72 };
      const optCfg = { omega: 16, zeta: 0.92 };
      const glowCfg = a.pressing ? { omega: 22, zeta: 0.9 } : { omega: 9.5, zeta: 0.95 };

      let moving = false;
      moving = stepSpring(a.sx, a.goal.sx, physCfg, dt) || moving;
      moving = stepSpring(a.sy, a.goal.sy, physCfg, dt) || moving;
      moving = stepSpring(a.tx, a.goal.tx, physCfg, dt) || moving;
      moving = stepSpring(a.ty, a.goal.ty, physCfg, dt) || moving;
      if (tier !== 'css') {
        moving = stepSpring(a.lx, a.goal.lx, optCfg, dt) || moving;
        moving = stepSpring(a.ly, a.goal.ly, optCfg, dt) || moving;
        moving = stepSpring(a.follow, a.goal.follow, optCfg, dt) || moving;
        moving = stepSpring(a.glow, a.goal.glow, glowCfg, dt) || moving;
        paintRef.current();
      }
      applyTransform();

      if (moving) {
        a.rafId = window.requestAnimationFrame(tick);
      }
    };
    a.rafId = window.requestAnimationFrame(tick);
  };

  useEffect(() => {
    const el = btnRef.current;
    if (!el || tier === 'css') {
      return;
    }
    let resizeRaf = 0;
    const syncSize = () => {
      resizeRaf = 0;
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) {
        return;
      }
      const nextW = Math.round(rect.width * 2) / 2;
      const nextH = Math.round(rect.height * 2) / 2;
      animRef.current.width = nextW;
      animRef.current.height = nextH;
      if (!animRef.current.pressing) {
        animRef.current.glowX = nextW * 0.5;
        animRef.current.glowY = nextH * 0.5;
      }
      paintRef.current();
    };

    syncSize();
    const observer = new ResizeObserver(() => {
      if (!resizeRaf) {
        resizeRaf = window.requestAnimationFrame(syncSize);
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      if (resizeRaf) {
        window.cancelAnimationFrame(resizeRaf);
      }
      if (animRef.current.rafId) {
        window.cancelAnimationFrame(animRef.current.rafId);
        animRef.current.rafId = 0;
      }
      el.style.removeProperty('scale');
      el.style.removeProperty('translate');
    };
  }, [tier]);

  useEffect(() => {
    if (tier !== 'css' && (radius >= 0 || variant)) {
      paintRef.current();
    }
  }, [radius, variant, tier]);

  const releasePress = () => {
    const a = animRef.current;
    if (!a.pressing) {
      return;
    }
    a.pressing = false;
    a.pointerId = -1;
    a.goal.sx = 1;
    a.goal.sy = 1;
    a.goal.tx = 0;
    a.goal.ty = 0;
    a.goal.glow = 0;
    if (btnRef.current) {
      delete btnRef.current.dataset.glassPressed;
    }
    startLoop();
  };

  const handleDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!disabled && event.isPrimary && event.button === 0 && !reduced) {
      const box = event.currentTarget.getBoundingClientRect();
      const a = animRef.current;
      a.pressing = true;
      a.pointerId = event.pointerId;
      a.originX = event.clientX;
      a.originY = event.clientY;
      a.glowX = event.clientX - box.left;
      a.glowY = event.clientY - box.top;
      const swell = event.pointerType === 'touch' ? 1.03 : 0.985;
      a.goal.sx = swell;
      a.goal.sy = swell;
      a.goal.glow = RIM_SPECS[variant].glowPeak;
      event.currentTarget.dataset.glassPressed = '';
      startLoop();
    }
    onPointerDown?.(event);
  };

  const handleMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (!disabled && !reduced && tier === 'full') {
      const box = event.currentTarget.getBoundingClientRect();
      const a = animRef.current;
      if (box.width > 0 && box.height > 0) {
        const nx = ((event.clientX - box.left) / box.width) * 2 - 1;
        const ny = ((event.clientY - box.top) / box.height) * 2 - 1;
        const len = Math.hypot(nx, ny) || 1;
        a.goal.lx = nx / len;
        a.goal.ly = ny / len;
        a.goal.follow = 0.85;
        if (a.pressing && a.pointerId === event.pointerId) {
          a.glowX = event.clientX - box.left;
          a.glowY = event.clientY - box.top;
          if (pull) {
            const dx = event.clientX - a.originX;
            const dy = event.clientY - a.originY;
            const rx = rubberBand(dx, box.width, 0.08);
            const ry = rubberBand(dy, box.height, 0.1);
            const stretch = Math.min(0.03, Math.hypot(rx, ry) / Math.max(box.height * 3, 60));
            const horiz = Math.abs(dx) >= Math.abs(dy);
            const base = event.pointerType === 'touch' ? 1.03 : 0.99;
            a.goal.sx = base * (horiz ? 1 + stretch : 1 - stretch * 0.5);
            a.goal.sy = base * (horiz ? 1 - stretch * 0.5 : 1 + stretch);
            a.goal.tx = rx;
            a.goal.ty = ry;
          }
        }
        startLoop();
      }
    }
    onPointerMove?.(event);
  };

  const handleUp = (event: PointerEvent<HTMLButtonElement>) => {
    releasePress();
    onPointerUp?.(event);
  };

  const handleCancel = (event: PointerEvent<HTMLButtonElement>) => {
    releasePress();
    onPointerCancel?.(event);
  };

  const handleLeave = (event: PointerEvent<HTMLButtonElement>) => {
    releasePress();
    const a = animRef.current;
    a.goal.lx = -0.52;
    a.goal.ly = -0.85;
    a.goal.follow = 0;
    startLoop();
    onPointerLeave?.(event);
  };

  const classes = ['lg-btn', `lg-btn-${variant}`, className].filter(Boolean).join(' ');

  return (
    <button
      {...rest}
      ref={btnRef}
      type={type}
      disabled={disabled}
      className={classes}
      data-glass-tier={tier}
      onPointerDown={handleDown}
      onPointerMove={handleMove}
      onPointerUp={handleUp}
      onPointerCancel={handleCancel}
      onPointerLeave={handleLeave}
    >
      {tier !== 'css' ? <canvas ref={canvasRef} className="lg-rim-canvas" /> : null}
      <span className="lg-btn-content">{children}</span>
    </button>
  );
}
