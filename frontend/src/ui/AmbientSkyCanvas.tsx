import { useEffect, useRef } from 'react';
import { GameAudio } from '../game/audio';
import { GameCanvasRenderer } from '../game/render2d';
import { GameSimulation, STAGE_HEIGHT, STAGE_WIDTH } from '../game/simulation';

// Fundo vivo do jogo (céu azul desfocado e discos em câmera lenta) exibido atrás do pareamento por QR.
export function AmbientSkyCanvas() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const silentAudio = new GameAudio();
    silentAudio.setMuted(true);
    const sim = new GameSimulation(silentAudio);
    sim.pointerVisible = false;
    sim.bottons = [];
    const renderer = new GameCanvasRenderer();

    // Discos decorativos em arco lento apenas para contextualizar o jogo antes do pareamento.
    interface AmbientDisc {
      kind: 'common' | 'angry';
      x: number;
      y: number;
      vx: number;
      vy: number;
      radius: number;
      rotation: number;
      angularVel: number;
    }

    const discs: AmbientDisc[] = [];
    let spawnTimer = 0.25;
    let seed = 0;

    const spawnAmbientDisc = (): void => {
      const idx = seed++;
      // Mantém os arcos nas laterais para emoldurar o cartão de QR central sem competir com ele.
      const leftSide = idx % 2 === 0;
      const startX = leftSide
        ? STAGE_WIDTH * (0.12 + (idx % 3) * 0.05)
        : STAGE_WIDTH * (0.78 + (idx % 3) * 0.04);
      const vx = leftSide ? 55 + (idx % 3) * 28 : -(55 + (idx % 3) * 28);
      const isAngry = idx % 5 === 3;
      discs.push({
        kind: isAngry ? 'angry' : 'common',
        x: startX,
        y: STAGE_HEIGHT + 72,
        vx,
        vy: -(790 + (idx % 4) * 65),
        radius: isAngry ? 48 : 54,
        rotation: idx * 0.8,
        angularVel: (leftSide ? 1 : -1) * (0.7 + (idx % 3) * 0.25),
      });
    };

    if (reducedMotion) {
      // Com movimento reduzido, posiciona 3 discos estáticos nas laterais do céu.
      discs.push(
        { kind: 'common', x: 250, y: 310, vx: 0, vy: 0, radius: 54, rotation: 0.3, angularVel: 0 },
        {
          kind: 'common',
          x: 1340,
          y: 280,
          vx: 0,
          vy: 0,
          radius: 54,
          rotation: -0.4,
          angularVel: 0,
        },
        { kind: 'angry', x: 1260, y: 610, vx: 0, vy: 0, radius: 46, rotation: 0.1, angularVel: 0 },
      );
    }

    let cssWidth = Math.max(1, window.innerWidth);
    let cssHeight = Math.max(1, window.innerHeight);

    const syncSize = (): void => {
      cssWidth = Math.max(1, canvas.clientWidth || window.innerWidth);
      cssHeight = Math.max(1, canvas.clientHeight || window.innerHeight);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(1, Math.round(cssWidth * dpr));
      const targetH = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const syncSimDiscs = (): void => {
      sim.bottons = discs.map((d, i) => ({
        id: i + 1,
        kind: d.kind,
        pairId: null,
        x: d.x,
        y: d.y,
        vx: d.vx,
        vy: d.vy,
        radius: d.radius,
        rotation: d.rotation,
        angularVel: d.angularVel,
        sliced: false,
        hitstopMs: 0,
        warningAlpha: 0,
        countedDrop: false,
      }));
    };

    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(canvas);

    if (reducedMotion) {
      syncSimDiscs();
      sim.phase = 'playing';
      renderer.render(ctx, cssWidth, cssHeight, sim, performance.now());
      return () => {
        ro.disconnect();
        silentAudio.dispose();
      };
    }

    let rafId = 0;
    let lastMs = performance.now();
    sim.phase = 'playing';

    const tick = (nowMs: number): void => {
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      spawnTimer -= dt;
      if (spawnTimer <= 0 && discs.length < 5) {
        spawnAmbientDisc();
        spawnTimer = 1.35;
      }

      for (let i = discs.length - 1; i >= 0; i -= 1) {
        const d = discs[i];
        if (!d) {
          continue;
        }
        d.x += d.vx * dt;
        d.y += d.vy * dt;
        d.vy += 580 * dt;
        d.rotation += d.angularVel * dt;
        if (d.y > STAGE_HEIGHT + 130 && d.vy > 0) {
          discs.splice(i, 1);
        }
      }

      syncSimDiscs();
      renderer.render(ctx, cssWidth, cssHeight, sim, nowMs);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      silentAudio.dispose();
    };
  }, []);

  return <canvas ref={canvasRef} className="ambient-sky-canvas" />;
}
