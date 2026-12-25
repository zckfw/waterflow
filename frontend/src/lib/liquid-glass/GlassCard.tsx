import {
  type ElementType,
  type HTMLAttributes,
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
  stepSpring,
} from './runtime';

export type GlassCardVariant = 'hybrid' | 'frosted' | 'clear';

export interface GlassCardProps extends HTMLAttributes<HTMLElement> {
  as?: ElementType;
  variant?: GlassCardVariant;
  radius?: number;
  interactive?: boolean;
  tier?: GlassTier;
  children?: ReactNode;
}

// Cartão de vidro óptico com borda squircle Apple e degradação automática para máquinas antigas.
export function GlassCard({
  as: Component = 'section',
  variant = 'hybrid',
  radius = 28,
  interactive = true,
  tier: forcedTier,
  className,
  children,
  onPointerMove,
  onPointerLeave,
  ...rest
}: GlassCardProps) {
  const hostRef = useRef<HTMLElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const tier = forcedTier ?? detectGlassTier();
  const reduced = prefersReducedMotion();

  const stateRef = useRef({
    lx: { x: -0.52, v: 0 },
    ly: { x: -0.85, v: 0 },
    follow: { x: 0, v: 0 },
    targetX: -0.52,
    targetY: -0.85,
    targetFollow: 0,
    width: 0,
    height: 0,
    rafId: 0,
    lastTs: 0,
  });

  const paintRef = useRef<() => void>(() => {});
  paintRef.current = () => {
    const canvas = canvasRef.current;
    const s = stateRef.current;
    if (!canvas || tier === 'css' || s.width < 4 || s.height < 4) {
      return;
    }
    const tokenKey =
      variant === 'clear' ? 'clearDark' : variant === 'frosted' ? 'frostedDark' : 'hybridDark';
    const tokens = FACE_TOKENS[tokenKey];
    const dpr = Math.min(window.devicePixelRatio || 1, recommendedDprCap(tier));

    renderGlassRim(
      canvas,
      {
        width: s.width,
        height: s.height,
        radius: Math.min(radius, Math.min(s.width, s.height) * 0.5),
        dpr,
        shine: tokens.shine,
        sheen: tokens.sheen,
        hairline: tokens.hairline,
        lightX: s.lx.x,
        lightY: s.ly.x,
        follow: s.follow.x,
        glowX: s.width * 0.5,
        glowY: s.height * 0.5,
        glowRadius: 1,
        glowStrength: 0,
      },
      tier,
    );
  };

  const startLoop = () => {
    const s = stateRef.current;
    if (s.rafId || tier !== 'full' || reduced) {
      return;
    }
    s.lastTs = performance.now();
    const tick = (ts: number) => {
      s.rafId = 0;
      const dt = (ts - s.lastTs) / 1000;
      s.lastTs = ts;
      const cfg = { omega: 13, zeta: 0.92 };
      const m1 = stepSpring(s.lx, s.targetX, cfg, dt);
      const m2 = stepSpring(s.ly, s.targetY, cfg, dt);
      const m3 = stepSpring(s.follow, s.targetFollow, cfg, dt);
      paintRef.current();
      if (m1 || m2 || m3) {
        s.rafId = window.requestAnimationFrame(tick);
      }
    };
    s.rafId = window.requestAnimationFrame(tick);
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host || tier === 'css') {
      return;
    }

    let resizeRaf = 0;
    const syncSize = () => {
      resizeRaf = 0;
      const rect = host.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) {
        return;
      }
      stateRef.current.width = Math.round(rect.width * 2) / 2;
      stateRef.current.height = Math.round(rect.height * 2) / 2;
      paintRef.current();
    };

    syncSize();
    const observer = new ResizeObserver(() => {
      if (!resizeRaf) {
        resizeRaf = window.requestAnimationFrame(syncSize);
      }
    });
    observer.observe(host);

    return () => {
      observer.disconnect();
      if (resizeRaf) {
        window.cancelAnimationFrame(resizeRaf);
      }
      if (stateRef.current.rafId) {
        window.cancelAnimationFrame(stateRef.current.rafId);
        stateRef.current.rafId = 0;
      }
    };
  }, [tier]);

  useEffect(() => {
    if (tier !== 'css' && (radius >= 0 || variant)) {
      paintRef.current();
    }
  }, [radius, variant, tier]);

  const handleMove = (event: PointerEvent<HTMLElement>) => {
    if (interactive && tier === 'full' && !reduced) {
      const box = event.currentTarget.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        const nx = ((event.clientX - box.left) / box.width) * 2 - 1;
        const ny = ((event.clientY - box.top) / box.height) * 2 - 1;
        const len = Math.hypot(nx, ny) || 1;
        stateRef.current.targetX = nx / len;
        stateRef.current.targetY = ny / len;
        stateRef.current.targetFollow = 0.55;
        startLoop();
      }
    }
    onPointerMove?.(event);
  };

  const handleLeave = (event: PointerEvent<HTMLElement>) => {
    if (interactive && tier === 'full' && !reduced) {
      stateRef.current.targetX = -0.52;
      stateRef.current.targetY = -0.85;
      stateRef.current.targetFollow = 0;
      startLoop();
    }
    onPointerLeave?.(event);
  };

  const classes = ['lg-card', `lg-card-${variant}`, className].filter(Boolean).join(' ');

  return (
    <Component
      {...rest}
      ref={hostRef}
      className={classes}
      data-glass-tier={tier}
      onPointerMove={handleMove}
      onPointerLeave={handleLeave}
    >
      {tier !== 'css' ? <canvas ref={canvasRef} className="lg-rim-canvas" /> : null}
      {children}
    </Component>
  );
}
