import {
  type BottonEntity,
  type GameSimulation,
  type SlicedHalf,
  STAGE_HEIGHT,
  STAGE_WIDTH,
} from './simulation';

// Renderizador Canvas 2D com céu desfocado pré-calculado uma única vez (60/120 fps leves).
export class GameCanvasRenderer {
  private readonly skyCache: HTMLCanvasElement;
  private skyReady = false;

  constructor() {
    this.skyCache = document.createElement('canvas');
    this.skyCache.width = STAGE_WIDTH;
    this.skyCache.height = STAGE_HEIGHT;
  }

  render(
    ctx: CanvasRenderingContext2D,
    canvasCssWidth: number,
    canvasCssHeight: number,
    sim: GameSimulation,
    nowMs: number,
  ): void {
    if (!this.skyReady) {
      this.paintBlurredSkyBackdrop();
      this.skyReady = true;
    }

    ctx.save();
    const bgGrad = ctx.createLinearGradient(0, 0, 0, canvasCssHeight);
    bgGrad.addColorStop(0, '#3a88e0');
    bgGrad.addColorStop(0.55, '#6cb7f5');
    bgGrad.addColorStop(1, '#bfe1fb');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, canvasCssWidth, canvasCssHeight);

    const scale = Math.min(canvasCssWidth / STAGE_WIDTH, canvasCssHeight / STAGE_HEIGHT);
    const offsetX = (canvasCssWidth - STAGE_WIDTH * scale) * 0.5;
    const offsetY = (canvasCssHeight - STAGE_HEIGHT * scale) * 0.5;

    const coverScale = Math.max(canvasCssWidth / STAGE_WIDTH, canvasCssHeight / STAGE_HEIGHT);
    const coverW = STAGE_WIDTH * coverScale;
    const coverH = STAGE_HEIGHT * coverScale;
    ctx.drawImage(
      this.skyCache,
      (canvasCssWidth - coverW) * 0.5,
      (canvasCssHeight - coverH) * 0.5,
      coverW,
      coverH,
    );

    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    this.drawPrecisionPairLinks(ctx, sim);

    if (sim.phase === 'ready') {
      this.drawReadyRing(ctx, nowMs);
    }

    for (const half of sim.halves) {
      this.drawSlicedHalf(ctx, half);
    }
    for (const botton of sim.bottons) {
      this.drawBotton(ctx, botton);
    }

    this.drawSparks(ctx, sim);
    this.drawPopups(ctx, sim);

    this.drawBladeTrail(ctx, sim, nowMs);
    if (sim.pointerVisible && sim.phase !== 'paused' && sim.phase !== 'result') {
      this.drawPointerTip(
        ctx,
        sim.visualPointerPos.x,
        sim.visualPointerPos.y,
        sim.pointerTriggerPressed || sim.pointerSlashing,
      );
    }

    if (sim.damageFlashAlpha > 0.01) {
      ctx.fillStyle = `rgba(220, 46, 56, ${(sim.damageFlashAlpha * 0.34).toFixed(3)})`;
      ctx.fillRect(0, 0, STAGE_WIDTH, STAGE_HEIGHT);
    }

    ctx.restore();
  }

  private paintBlurredSkyBackdrop(): void {
    const raw = document.createElement('canvas');
    raw.width = STAGE_WIDTH;
    raw.height = STAGE_HEIGHT;
    const rctx = raw.getContext('2d');
    const out = this.skyCache.getContext('2d');
    if (!rctx || !out) {
      return;
    }

    const sky = rctx.createLinearGradient(0, 0, 0, STAGE_HEIGHT);
    sky.addColorStop(0, '#2a75cf');
    sky.addColorStop(0.45, '#5ca8ef');
    sky.addColorStop(0.82, '#9bd0fa');
    sky.addColorStop(1, '#d3ecff');
    rctx.fillStyle = sky;
    rctx.fillRect(0, 0, STAGE_WIDTH, STAGE_HEIGHT);

    const sunX = STAGE_WIDTH * 0.8;
    const sunY = STAGE_HEIGHT * 0.22;
    const sunGlow = rctx.createRadialGradient(sunX, sunY, 18, sunX, sunY, 390);
    sunGlow.addColorStop(0, 'rgba(255, 253, 240, 0.96)');
    sunGlow.addColorStop(0.18, 'rgba(255, 250, 224, 0.72)');
    sunGlow.addColorStop(0.5, 'rgba(186, 226, 255, 0.25)');
    sunGlow.addColorStop(1, 'rgba(186, 226, 255, 0)');
    rctx.fillStyle = sunGlow;
    rctx.fillRect(0, 0, STAGE_WIDTH, STAGE_HEIGHT);

    const clouds: Array<[number, number, number, number, number]> = [
      [260, 740, 290, 115, 0.78],
      [540, 790, 340, 125, 0.82],
      [980, 760, 380, 135, 0.85],
      [1340, 710, 330, 125, 0.86],
      [1210, 440, 260, 95, 0.42],
      [340, 470, 240, 84, 0.3],
      [810, 840, 420, 130, 0.9],
    ];
    for (const [cx, cy, rx, ry, alpha] of clouds) {
      const grad = rctx.createRadialGradient(cx, cy - ry * 0.2, rx * 0.1, cx, cy, rx);
      grad.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
      grad.addColorStop(0.6, `rgba(241, 249, 255, ${(alpha * 0.65).toFixed(2)})`);
      grad.addColorStop(1, 'rgba(225, 242, 255, 0)');
      rctx.save();
      rctx.translate(cx, cy);
      rctx.scale(1, ry / rx);
      rctx.beginPath();
      rctx.arc(0, 0, rx, 0, Math.PI * 2);
      rctx.fillStyle = grad;
      rctx.fill();
      rctx.restore();
    }

    out.save();
    out.filter = 'blur(12px)';
    out.drawImage(raw, -16, -16, STAGE_WIDTH + 32, STAGE_HEIGHT + 32);
    out.restore();

    const topLegibility = out.createLinearGradient(0, 0, 0, 120);
    topLegibility.addColorStop(0, 'rgba(13, 35, 70, 0.34)');
    topLegibility.addColorStop(1, 'rgba(13, 35, 70, 0)');
    out.fillStyle = topLegibility;
    out.fillRect(0, 0, STAGE_WIDTH, 120);
  }

  private drawReadyRing(ctx: CanvasRenderingContext2D, nowMs: number): void {
    const cx = STAGE_WIDTH * 0.5;
    const cy = STAGE_HEIGHT * 0.5;
    const pulse = 1 + 0.04 * Math.sin(nowMs * 0.005);

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, 114 * pulse, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
    ctx.lineWidth = 3;
    ctx.setLineDash([12, 10]);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.font = '700 20px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#0b224a';
    ctx.fillText('SLICE TO START', cx, cy + 150);
    ctx.restore();
  }

  private drawPrecisionPairLinks(ctx: CanvasRenderingContext2D, sim: GameSimulation): void {
    const groups = new Map<number, BottonEntity[]>();
    for (const b of sim.bottons) {
      if (b.pairId !== null && !b.sliced) {
        const list = groups.get(b.pairId) ?? [];
        list.push(b);
        groups.set(b.pairId, list);
      }
    }
    for (const pair of groups.values()) {
      const a = pair[0];
      const b = pair[1];
      if (!a || !b) {
        continue;
      }
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 232, 145, 0.72)';
      ctx.lineWidth = 3;
      ctx.setLineDash([10, 10]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawBotton(ctx: CanvasRenderingContext2D, b: BottonEntity): void {
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(b.rotation);
    paintBottonFace(ctx, b.radius, b.kind, b.pairId !== null);
    ctx.restore();

    if (b.kind === 'angry' && b.warningAlpha > 0.02 && b.y > STAGE_HEIGHT - 160) {
      ctx.save();
      ctx.globalAlpha = b.warningAlpha;
      ctx.fillStyle = '#c81e2b';
      ctx.beginPath();
      ctx.arc(b.x, STAGE_HEIGHT - 34, 18, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(b.x - 6, STAGE_HEIGHT - 40);
      ctx.lineTo(b.x + 6, STAGE_HEIGHT - 28);
      ctx.moveTo(b.x + 6, STAGE_HEIGHT - 40);
      ctx.lineTo(b.x - 6, STAGE_HEIGHT - 28);
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawSlicedHalf(ctx: CanvasRenderingContext2D, h: SlicedHalf): void {
    ctx.save();
    ctx.globalAlpha = h.alpha;
    ctx.translate(h.x, h.y);
    ctx.rotate(h.cutAngleRad + h.rotation);

    ctx.fillStyle = '#d7e0ec';
    ctx.fillRect(-h.radius * 0.35, h.side > 0 ? 2 : -12, 16, 10);
    ctx.fillRect(h.radius * 0.2, h.side > 0 ? 2 : -12, 16, 10);

    ctx.beginPath();
    if (h.side > 0) {
      ctx.rect(-h.radius - 14, 0, (h.radius + 14) * 2, h.radius + 14);
    } else {
      ctx.rect(-h.radius - 14, -h.radius - 14, (h.radius + 14) * 2, h.radius + 14);
    }
    ctx.clip();

    paintBottonFace(ctx, h.radius, h.kind, h.pairAccent);

    ctx.strokeStyle = '#f2f6fb';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(-h.radius, 0);
    ctx.lineTo(h.radius, 0);
    ctx.stroke();

    ctx.restore();
  }

  private drawSparks(ctx: CanvasRenderingContext2D, sim: GameSimulation): void {
    for (const s of sim.sparks) {
      const progress = s.lifeMs / s.maxLifeMs;
      const alpha = Math.max(0, 1 - progress);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.size * (1 - progress * 0.4), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  private drawPopups(ctx: CanvasRenderingContext2D, sim: GameSimulation): void {
    for (const p of sim.popups) {
      const progress = p.lifeMs / p.maxLifeMs;
      const alpha = progress < 0.2 ? progress / 0.2 : Math.max(0, 1 - (progress - 0.2) / 0.8);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = '700 28px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 5;
      ctx.strokeStyle = 'rgba(11, 34, 74, 0.78)';
      ctx.strokeText(p.text, p.x, p.y);
      ctx.fillStyle = p.color;
      ctx.fillText(p.text, p.x, p.y);
      ctx.restore();
    }
  }

  private drawBladeTrail(ctx: CanvasRenderingContext2D, sim: GameSimulation, nowMs: number): void {
    const nodes = sim.trail;
    if (nodes.length < 2) {
      return;
    }

    for (let i = 1; i < nodes.length; i += 1) {
      const prev = nodes[i - 1];
      const curr = nodes[i];
      if (!prev || !curr || curr.breakBefore) {
        continue;
      }
      const age = Math.max(0, Math.min(1, (nowMs - curr.createdMs) / 105));
      const life = 1 - age;
      if (life <= 0.02) {
        continue;
      }

      if (curr.slashing || prev.slashing) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(curr.x, curr.y);
        ctx.strokeStyle = `rgba(11, 34, 74, ${(life * 0.88).toFixed(3)})`;
        ctx.lineWidth = 4 + life * 17;
        ctx.stroke();

        ctx.strokeStyle = `rgba(255, 255, 255, ${(life * 0.98).toFixed(3)})`;
        ctx.lineWidth = 2 + life * 10;
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(curr.x, curr.y);
        ctx.strokeStyle = `rgba(11, 34, 74, ${(life * 0.3).toFixed(3)})`;
        ctx.lineWidth = 2.5 * life;
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  private drawPointerTip(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    slashing: boolean,
  ): void {
    ctx.save();
    const size = slashing ? 16 : 11;
    drawDiamond(ctx, x, y, size + 3.5, '#0b224a', '#0b224a');
    drawDiamond(ctx, x, y, size, slashing ? '#ffffff' : '#7ce8ff', '#ffffff');
    ctx.restore();
  }
}

function paintBottonFace(
  ctx: CanvasRenderingContext2D,
  radius: number,
  kind: 'common' | 'angry',
  pairAccent: boolean,
): void {
  if (kind === 'angry') {
    const teeth = 16;
    ctx.beginPath();
    for (let i = 0; i < teeth * 2; i += 1) {
      const ang = (i * Math.PI) / teeth;
      const r = i % 2 === 0 ? radius + 6 : radius - 3;
      const px = Math.cos(ang) * r;
      const py = Math.sin(ang) * r;
      if (i === 0) {
        ctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.closePath();
    ctx.fillStyle = '#1b1d24';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#ff6961';
    ctx.stroke();

    const enamel = ctx.createRadialGradient(-radius * 0.25, -radius * 0.28, 6, 0, 0, radius);
    enamel.addColorStop(0, '#a61c2b');
    enamel.addColorStop(1, '#3b0b12');
    ctx.beginPath();
    ctx.arc(0, 0, radius - 7, 0, Math.PI * 2);
    ctx.fillStyle = enamel;
    ctx.fill();

    ctx.strokeStyle = '#ffffff';
    ctx.lineCap = 'round';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(-radius * 0.42, -radius * 0.34);
    ctx.lineTo(-radius * 0.08, -radius * 0.16);
    ctx.moveTo(radius * 0.42, -radius * 0.34);
    ctx.lineTo(radius * 0.08, -radius * 0.16);
    ctx.stroke();

    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(-radius * 0.28, -radius * 0.02);
    ctx.lineTo(radius * 0.28, radius * 0.44);
    ctx.moveTo(radius * 0.28, -radius * 0.02);
    ctx.lineTo(-radius * 0.28, radius * 0.44);
    ctx.stroke();
    return;
  }

  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fillStyle = pairAccent ? '#f4c553' : '#e6edf7';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = pairAccent ? '#fff4cc' : '#96adc9';
  ctx.stroke();

  const innerR = radius - 7;
  const enamel = ctx.createRadialGradient(-innerR * 0.3, -innerR * 0.32, 4, 0, 0, innerR);
  enamel.addColorStop(0, '#ffffff');
  enamel.addColorStop(0.65, pairAccent ? '#fff5d6' : '#dff0ff');
  enamel.addColorStop(1, pairAccent ? '#f0d38c' : '#9bc8f5');
  ctx.beginPath();
  ctx.arc(0, 0, innerR, 0, Math.PI * 2);
  ctx.fillStyle = enamel;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  drawFourPointStar(ctx, 0, 0, innerR * 0.56, innerR * 0.2, pairAccent ? '#8d5b00' : '#184b8c');

  ctx.beginPath();
  ctx.ellipse(-innerR * 0.32, -innerR * 0.36, innerR * 0.22, innerR * 0.11, -0.55, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
  ctx.fill();
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  fill: string,
): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const ang = (i * Math.PI) / 4 - Math.PI * 0.5;
    const r = i % 2 === 0 ? outerR : innerR;
    const px = cx + Math.cos(ang) * r;
    const py = cy + Math.sin(ang) * r;
    if (i === 0) {
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function drawDiamond(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  fill: string,
  stroke: string,
): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r * 0.78, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r * 0.78, cy);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}
