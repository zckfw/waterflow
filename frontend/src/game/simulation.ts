import type { GameAudio } from './audio';
import { type Point2D, testSlashAgainstDisc } from './hitTest';
import type { PointerSample } from './input';

export const STAGE_WIDTH = 1600;
export const STAGE_HEIGHT = 900;

export type RoundPhase = 'ready' | 'countdown' | 'playing' | 'paused' | 'result';

export type BottonKind = 'common' | 'angry';

export interface BottonEntity {
  id: number;
  kind: BottonKind;
  pairId: number | null;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  rotation: number;
  angularVel: number;
  sliced: boolean;
  hitstopMs: number;
  warningAlpha: number;
  countedDrop: boolean;
  isStartBadge?: boolean;
}

export interface SlicedHalf {
  id: number;
  kind: BottonKind;
  pairAccent: boolean;
  side: -1 | 1;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  cutAngleRad: number;
  rotation: number;
  angularVel: number;
  alpha: number;
}

export interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  lifeMs: number;
  maxLifeMs: number;
}

export interface FloatingPopup {
  id: number;
  text: string;
  x: number;
  y: number;
  color: string;
  lifeMs: number;
  maxLifeMs: number;
}

export interface TrailNode {
  x: number;
  y: number;
  createdMs: number;
  slashing: boolean;
  breakBefore: boolean;
}

export interface HudSnapshot {
  phase: RoundPhase;
  countdownDigit: number;
  countdownProgress: number;
  score: number;
  combo: number;
  bestCombo: number;
  lives: number;
  timeRemainingSec: number;
  slicedCount: number;
  dangersAvoided: number;
}

const ROUND_DURATION_SEC = 60;
const INITIAL_LIVES = 3;
const GRAVITY_PX_PER_SEC2 = 1040;
const HALF_BLADE_WIDTH = 22;
const TRAIL_TTL_MS = 105;
const HITSTOP_MS = 28;
const DAMAGE_GRACE_MS = 600;
const COUNTDOWN_STEP_MS = 780;
const COUNTDOWN_TOTAL_MS = COUNTDOWN_STEP_MS * 3;

export class GameSimulation {
  phase: RoundPhase = 'ready';
  countdownRemainingMs = 0;
  countdownDigit = 3;
  private lastTickedDigit = 4;

  score = 0;
  combo = 0;
  bestCombo = 0;
  lives = INITIAL_LIVES;
  elapsedRoundSec = 0;
  slicedCount = 0;
  dangersAvoided = 0;

  bottons: BottonEntity[] = [];
  halves: SlicedHalf[] = [];
  sparks: SparkParticle[] = [];
  popups: FloatingPopup[] = [];
  trail: TrailNode[] = [];

  pointerPos: Point2D = { x: STAGE_WIDTH * 0.5, y: STAGE_HEIGHT * 0.5 };
  visualPointerPos: Point2D = { x: STAGE_WIDTH * 0.5, y: STAGE_HEIGHT * 0.5 };
  pointerVisible = true;
  pointerTriggerPressed = false;
  pointerSlashing = false;
  damageFlashAlpha = 0;

  private nextEntityId = 1;
  private nextPairId = 1;
  private nextWaveAtSec = 0.55;
  private waveIndex = 0;
  private damageGraceMs = 0;
  private lastPointerPoint: Point2D | null = null;
  private lastPointerMs = 0;
  private wasSlashing = false;
  private startBadgeAngle = 0;

  private strokeCommonHits = 0;
  private strokePrecisionPairs = new Map<number, number>();
  private strokeHitAngry = false;

  private readonly audio: GameAudio;

  constructor(audio: GameAudio) {
    this.audio = audio;
    this.enterReadyLobby();
  }

  getHudSnapshot(): HudSnapshot {
    const countdownProgress =
      this.phase === 'countdown'
        ? Math.max(
            0,
            Math.min(1, (this.countdownRemainingMs % COUNTDOWN_STEP_MS) / COUNTDOWN_STEP_MS),
          )
        : 0;
    return {
      phase: this.phase,
      countdownDigit: this.countdownDigit,
      countdownProgress,
      score: this.score,
      combo: this.combo,
      bestCombo: this.bestCombo,
      lives: this.lives,
      timeRemainingSec: Math.max(0, ROUND_DURATION_SEC - this.elapsedRoundSec),
      slicedCount: this.slicedCount,
      dangersAvoided: this.dangersAvoided,
    };
  }

  enterReadyLobby(): void {
    this.clearArenaEntities();
    this.phase = 'ready';
    this.score = 0;
    this.combo = 0;
    this.bestCombo = 0;
    this.lives = INITIAL_LIVES;
    this.elapsedRoundSec = 0;
    this.spawnStartBadge();
  }

  // Inicia o contador 3 -> 2 -> 1 -> GO! com tick sonoro antes da primeira onda.
  startCountdown(keepParticles = false): void {
    if (!keepParticles) {
      this.clearArenaEntities();
    } else {
      this.bottons = [];
      this.clearTrail();
    }
    this.phase = 'countdown';
    this.countdownRemainingMs = COUNTDOWN_TOTAL_MS;
    this.countdownDigit = 3;
    this.lastTickedDigit = 3;
    this.score = 0;
    this.combo = 0;
    this.bestCombo = 0;
    this.lives = INITIAL_LIVES;
    this.elapsedRoundSec = 0;
    this.slicedCount = 0;
    this.dangersAvoided = 0;
    this.nextWaveAtSec = 0.45;
    this.waveIndex = 0;
    this.damageGraceMs = 0;
    this.damageFlashAlpha = 0;
    this.resetStrokeCounters();
    this.audio.playCountdownTick(3);
  }

  pause(): void {
    if (this.phase === 'playing' || this.phase === 'countdown') {
      this.phase = 'paused';
      this.clearTrail();
    }
  }

  resume(): void {
    if (this.phase === 'paused') {
      this.phase = this.countdownRemainingMs > 0 ? 'countdown' : 'playing';
      this.clearTrail();
    }
  }

  clearTrail(): void {
    this.trail = [];
    this.lastPointerPoint = null;
    this.wasSlashing = false;
    this.pointerSlashing = false;
    this.resetStrokeCounters();
  }

  applyPointerSample(sample: PointerSample): void {
    const x = STAGE_WIDTH * 0.5 * (1 + sample.nx);
    const y = STAGE_HEIGHT * 0.5 * (1 + sample.ny);
    const nowMs = sample.timestampMs;

    this.pointerPos = { x, y };
    this.pointerTriggerPressed = sample.triggerPressed;
    this.pointerSlashing = sample.slashing;

    if (sample.segmentBreak) {
      this.visualPointerPos = { x, y };
      this.lastPointerPoint = { x, y };
      this.lastPointerMs = nowMs;
      this.wasSlashing = false;
      this.resetStrokeCounters();
      this.trail.push({ x, y, createdMs: nowMs, slashing: false, breakBefore: true });
      return;
    }

    if (sample.slashing && !this.wasSlashing) {
      this.resetStrokeCounters();
      this.audio.playWhoosh(Math.min(1.5, Math.max(0.75, sample.speedDegPerSec / 140)));
    } else if (!sample.slashing && this.wasSlashing) {
      this.resetStrokeCounters();
    }
    this.wasSlashing = sample.slashing;

    this.trail.push({ x, y, createdMs: nowMs, slashing: sample.slashing, breakBefore: false });

    const prev = this.lastPointerPoint;
    const dtSec =
      this.lastPointerMs > 0
        ? Math.max(0.004, Math.min(0.1, (nowMs - this.lastPointerMs) / 1000))
        : 1 / 60;

    if ((this.phase === 'ready' || this.phase === 'playing') && prev && sample.slashing) {
      this.processSlashSegment(prev, { x, y }, dtSec);
    }

    this.lastPointerPoint = { x, y };
    this.lastPointerMs = nowMs;
  }

  step(dtSec: number, nowMs: number, reducedMotion: boolean): void {
    const safeDt = Math.min(0.05, Math.max(0.001, dtSec));

    const blend = 1 - Math.exp(-40 * safeDt);
    this.visualPointerPos = {
      x: this.visualPointerPos.x + (this.pointerPos.x - this.visualPointerPos.x) * blend,
      y: this.visualPointerPos.y + (this.pointerPos.y - this.visualPointerPos.y) * blend,
    };

    while (this.trail.length > 0) {
      const first = this.trail[0];
      if (!first || nowMs - first.createdMs <= TRAIL_TTL_MS) {
        break;
      }
      this.trail.shift();
    }

    if (this.damageGraceMs > 0) {
      this.damageGraceMs = Math.max(0, this.damageGraceMs - safeDt * 1000);
    }
    if (this.damageFlashAlpha > 0) {
      this.damageFlashAlpha = Math.max(0, this.damageFlashAlpha - safeDt * 2.8);
    }

    if (this.phase === 'paused' || this.phase === 'result') {
      this.stepParticles(safeDt, reducedMotion);
      return;
    }

    if (this.phase === 'ready') {
      this.startBadgeAngle += safeDt * 0.75;
      for (const b of this.bottons) {
        if (b.isStartBadge && !b.sliced) {
          b.rotation = this.startBadgeAngle;
          b.y = STAGE_HEIGHT * 0.5 + Math.sin(this.startBadgeAngle * 2.2) * 10;
        }
      }
      this.stepParticles(safeDt, reducedMotion);
      return;
    }

    if (this.phase === 'countdown') {
      this.countdownRemainingMs = Math.max(0, this.countdownRemainingMs - safeDt * 1000);
      const digit = Math.ceil(this.countdownRemainingMs / COUNTDOWN_STEP_MS);
      if (digit !== this.lastTickedDigit) {
        this.lastTickedDigit = digit;
        this.countdownDigit = digit;
        if (digit === 2 || digit === 1) {
          this.audio.playCountdownTick(digit);
        } else if (digit === 0) {
          this.audio.playCountdownTick(0);
          this.spawnPopup('GO', STAGE_WIDTH * 0.5, STAGE_HEIGHT * 0.48, '#ffffff');
          this.phase = 'playing';
        }
      }
      this.stepParticles(safeDt, reducedMotion);
      return;
    }

    // Rodada de 60 segundos.
    this.elapsedRoundSec += safeDt;
    if (this.elapsedRoundSec >= ROUND_DURATION_SEC) {
      this.elapsedRoundSec = ROUND_DURATION_SEC;
      this.phase = 'result';
      this.clearTrail();
      return;
    }

    if (
      this.elapsedRoundSec >= this.nextWaveAtSec &&
      this.elapsedRoundSec < ROUND_DURATION_SEC - 1.5
    ) {
      this.spawnScheduledWave();
    }

    this.stepEntities(safeDt, reducedMotion);
  }

  private spawnStartBadge(): void {
    this.bottons.push({
      id: this.nextEntityId++,
      kind: 'common',
      pairId: null,
      x: STAGE_WIDTH * 0.5,
      y: STAGE_HEIGHT * 0.5,
      vx: 0,
      vy: 0,
      radius: 74,
      rotation: 0,
      angularVel: 0.75,
      sliced: false,
      hitstopMs: 0,
      warningAlpha: 0,
      countedDrop: false,
      isStartBadge: true,
    });
  }

  private spawnScheduledWave(): void {
    const t = this.elapsedRoundSec;
    const idx = this.waveIndex++;

    if (t < 10) {
      const centerOffset = ((idx % 3) - 1) * 190;
      const startX = STAGE_WIDTH * 0.5 + centerOffset;
      const apexX = STAGE_WIDTH * 0.5 - centerOffset * 0.45;
      this.launchBotton('common', startX, apexX, 265 + (idx % 2) * 55, 64, null);
      this.nextWaveAtSec = t + 1.8;
      return;
    }

    if (t < 25) {
      if (idx % 3 === 1) {
        const leftSide = idx % 2 === 0;
        const dangerX = leftSide ? STAGE_WIDTH * 0.34 : STAGE_WIDTH * 0.66;
        const safeX = leftSide ? STAGE_WIDTH * 0.68 : STAGE_WIDTH * 0.32;
        this.launchBotton('angry', dangerX, dangerX + (leftSide ? 40 : -40), 285, 58, null);
        this.launchBotton('common', safeX, safeX + (leftSide ? -60 : 60), 245, 60, null);
      } else {
        this.launchBotton('common', STAGE_WIDTH * 0.28, STAGE_WIDTH * 0.42, 235, 60, null);
        this.launchBotton('common', STAGE_WIDTH * 0.72, STAGE_WIDTH * 0.58, 280, 60, null);
      }
      this.nextWaveAtSec = t + 1.9;
      return;
    }

    if (t < 45) {
      const count = 2 + (idx % 3);
      const includeAngry = idx % 2 === 0;
      const slots = buildSafeWaveSlots(count, includeAngry, idx);
      for (const slot of slots) {
        this.launchBotton(slot.kind, slot.startX, slot.apexX, slot.apexY, slot.radius, null);
      }
      this.nextWaveAtSec = t + 2.05;
      return;
    }

    const pairId = this.nextPairId++;
    const flip = idx % 2 === 0;
    const commonA = flip ? STAGE_WIDTH * 0.26 : STAGE_WIDTH * 0.74;
    const commonB = flip ? STAGE_WIDTH * 0.44 : STAGE_WIDTH * 0.56;
    const angryX = flip ? STAGE_WIDTH * 0.76 : STAGE_WIDTH * 0.24;

    this.launchBotton('common', commonA, commonA + (flip ? 70 : -70), 235, 56, pairId);
    this.launchBotton('common', commonB, commonB + (flip ? 55 : -55), 290, 56, pairId);
    this.launchBotton('angry', angryX, angryX + (flip ? -35 : 35), 265, 56, null);
    this.nextWaveAtSec = t + 2.15;
  }

  private launchBotton(
    kind: BottonKind,
    startX: number,
    apexX: number,
    apexY: number,
    radius: number,
    pairId: number | null,
  ): void {
    const startY = STAGE_HEIGHT + radius + 16;
    const rise = Math.max(240, startY - apexY);
    const vy = -Math.sqrt(2 * GRAVITY_PX_PER_SEC2 * rise);
    const timeToApex = Math.abs(vy) / GRAVITY_PX_PER_SEC2;
    const vx = (apexX - startX) / Math.max(0.35, timeToApex);

    const id = this.nextEntityId++;
    this.bottons.push({
      id,
      kind,
      pairId,
      x: startX,
      y: startY,
      vx,
      vy,
      radius,
      rotation: ((id * 0.73) % (Math.PI * 2)) - Math.PI,
      angularVel: (id % 2 === 0 ? 1 : -1) * (1.2 + (id % 4) * 0.35),
      sliced: false,
      hitstopMs: 0,
      warningAlpha: kind === 'angry' ? 1 : 0,
      countedDrop: false,
    });
  }

  private processSlashSegment(p0: Point2D, p1: Point2D, dtSec: number): void {
    const candidates: Array<{ entity: BottonEntity; t: number; angleRad: number }> = [];

    for (const entity of this.bottons) {
      if (entity.sliced) {
        continue;
      }
      const res = testSlashAgainstDisc(p0, p1, entity, dtSec, HALF_BLADE_WIDTH);
      if (res.hit) {
        candidates.push({ entity, t: res.t, angleRad: res.angleRad });
      }
    }

    candidates.sort((a, b) => a.t - b.t);

    for (const hit of candidates) {
      const entity = hit.entity;
      if (entity.sliced) {
        continue;
      }

      if (entity.isStartBadge) {
        entity.sliced = true;
        this.spawnHalvesAndSparks(entity, hit.angleRad);
        this.audio.playSlice(2);
        this.startCountdown(true);
        return;
      }

      if (entity.kind === 'angry') {
        const overlapsCommon = this.bottons.some(
          (other) =>
            !other.sliced &&
            other.kind === 'common' &&
            Math.hypot(other.x - entity.x, other.y - entity.y) < other.radius + entity.radius + 14,
        );
        if (overlapsCommon || this.damageGraceMs > 0) {
          continue;
        }
        entity.sliced = true;
        this.strokeHitAngry = true;
        this.combo = 0;
        this.lives = Math.max(0, this.lives - 1);
        this.damageGraceMs = DAMAGE_GRACE_MS;
        this.damageFlashAlpha = 0.7;
        this.spawnHalvesAndSparks(entity, hit.angleRad);
        this.spawnPopup('-1 LIFE', entity.x, entity.y - 20, '#ff6961');
        this.audio.playDangerHit();
        if (this.lives <= 0) {
          this.phase = 'result';
          this.clearTrail();
          return;
        }
        continue;
      }

      entity.sliced = true;
      entity.hitstopMs = HITSTOP_MS;
      this.spawnHalvesAndSparks(entity, hit.angleRad);

      this.slicedCount += 1;
      this.combo += 1;
      if (this.combo > this.bestCombo) {
        this.bestCombo = this.combo;
      }

      this.strokeCommonHits += 1;
      let points = 10;
      let popupLabel = '+10';
      let popupColor = '#ffffff';

      let awardedPrecision = false;
      if (entity.pairId !== null && !this.strokeHitAngry) {
        const pairCount = (this.strokePrecisionPairs.get(entity.pairId) ?? 0) + 1;
        this.strokePrecisionPairs.set(entity.pairId, pairCount);
        if (pairCount === 2) {
          points += 15;
          awardedPrecision = true;
          popupLabel = 'PRECISION +25';
          popupColor = '#ffe082';
          this.audio.playPrecisionBonus();
        }
      }

      if (!awardedPrecision) {
        if (this.strokeCommonHits > 1) {
          points += 5;
          popupLabel = `COMBO +${points}`;
          popupColor = '#bfe3ff';
        }
        this.audio.playSlice(this.combo);
      }

      this.score += points;
      this.spawnPopup(popupLabel, entity.x, entity.y - 24, popupColor);
    }
  }

  private spawnHalvesAndSparks(entity: BottonEntity, cutAngleRad: number): void {
    const nx = -Math.sin(cutAngleRad);
    const ny = Math.cos(cutAngleRad);
    const impulse = 210;

    for (const side of [-1, 1] as const) {
      this.halves.push({
        id: this.nextEntityId++,
        kind: entity.kind,
        pairAccent: entity.pairId !== null,
        side,
        x: entity.x + nx * side * 6,
        y: entity.y + ny * side * 6,
        vx: entity.vx + nx * side * impulse,
        vy: entity.vy + ny * side * impulse - 80,
        radius: entity.radius,
        cutAngleRad,
        rotation: 0,
        angularVel: side * 3.6,
        alpha: 1,
      });
    }

    const sparkCount = 14;
    const sparkPalette =
      entity.kind === 'angry'
        ? ['#ff6961', '#ffd0cc', '#ffffff']
        : entity.pairId !== null
          ? ['#ffe082', '#ffffff', '#7cc4ff']
          : ['#ffffff', '#bfe3ff', '#5cb4ff'];

    for (let i = 0; i < sparkCount; i += 1) {
      const spread = (i / sparkCount) * Math.PI * 2 + cutAngleRad * 0.5;
      const speed = 190 + ((i * 73) % 250);
      this.sparks.push({
        x: entity.x,
        y: entity.y,
        vx: Math.cos(spread) * speed + entity.vx * 0.25,
        vy: Math.sin(spread) * speed + entity.vy * 0.25,
        size: 3 + (i % 3) * 1.4,
        color: sparkPalette[i % sparkPalette.length] ?? '#ffffff',
        lifeMs: 0,
        maxLifeMs: 280 + (i % 4) * 55,
      });
    }
  }

  private spawnPopup(text: string, x: number, y: number, color: string): void {
    this.popups.push({
      id: this.nextEntityId++,
      text,
      x: Math.max(120, Math.min(STAGE_WIDTH - 120, x)),
      y: Math.max(110, Math.min(STAGE_HEIGHT - 80, y)),
      color,
      lifeMs: 0,
      maxLifeMs: 650,
    });
  }

  private stepEntities(dtSec: number, reducedMotion: boolean): void {
    const outY = STAGE_HEIGHT + 150;

    for (let i = this.bottons.length - 1; i >= 0; i -= 1) {
      const b = this.bottons[i];
      if (!b || b.sliced) {
        this.bottons.splice(i, 1);
        continue;
      }
      if (b.hitstopMs > 0) {
        b.hitstopMs = Math.max(0, b.hitstopMs - dtSec * 1000);
        continue;
      }
      b.x += b.vx * dtSec;
      b.y += b.vy * dtSec;
      b.vy += GRAVITY_PX_PER_SEC2 * dtSec;
      b.rotation += b.angularVel * dtSec;
      if (b.warningAlpha > 0) {
        b.warningAlpha = Math.max(0, b.warningAlpha - dtSec * 1.4);
      }

      if (b.y > outY && b.vy > 0) {
        if (!b.countedDrop && this.phase === 'playing') {
          b.countedDrop = true;
          if (b.kind === 'common') {
            this.combo = 0;
          } else {
            this.dangersAvoided += 1;
          }
        }
        this.bottons.splice(i, 1);
      }
    }

    this.stepParticles(dtSec, reducedMotion);
  }

  private stepParticles(dtSec: number, reducedMotion: boolean): void {
    const outY = STAGE_HEIGHT + 180;

    for (let i = this.halves.length - 1; i >= 0; i -= 1) {
      const h = this.halves[i];
      if (!h) {
        continue;
      }
      h.x += h.vx * dtSec;
      h.y += h.vy * dtSec;
      h.vy += GRAVITY_PX_PER_SEC2 * 1.05 * dtSec;
      h.rotation += h.angularVel * dtSec;
      h.alpha = Math.max(0, h.alpha - dtSec * (reducedMotion ? 2.4 : 1.15));
      if (h.y > outY || h.alpha <= 0.01) {
        this.halves.splice(i, 1);
      }
    }

    for (let i = this.sparks.length - 1; i >= 0; i -= 1) {
      const s = this.sparks[i];
      if (!s) {
        continue;
      }
      s.lifeMs += dtSec * 1000;
      s.x += s.vx * dtSec;
      s.y += s.vy * dtSec;
      s.vy += GRAVITY_PX_PER_SEC2 * 0.45 * dtSec;
      if (s.lifeMs >= s.maxLifeMs) {
        this.sparks.splice(i, 1);
      }
    }

    for (let i = this.popups.length - 1; i >= 0; i -= 1) {
      const p = this.popups[i];
      if (!p) {
        continue;
      }
      p.lifeMs += dtSec * 1000;
      p.y -= 48 * dtSec;
      if (p.lifeMs >= p.maxLifeMs) {
        this.popups.splice(i, 1);
      }
    }
  }

  private resetStrokeCounters(): void {
    this.strokeCommonHits = 0;
    this.strokePrecisionPairs.clear();
    this.strokeHitAngry = false;
  }

  private clearArenaEntities(): void {
    this.bottons = [];
    this.halves = [];
    this.sparks = [];
    this.popups = [];
    this.clearTrail();
  }
}

interface WaveSlot {
  kind: BottonKind;
  startX: number;
  apexX: number;
  apexY: number;
  radius: number;
}

function buildSafeWaveSlots(count: number, includeAngry: boolean, seed: number): WaveSlot[] {
  const lanes = [0.22, 0.4, 0.6, 0.78];
  const slots: WaveSlot[] = [];
  const angryLaneIdx = includeAngry ? seed % count : -1;

  for (let i = 0; i < count; i += 1) {
    const lane = lanes[(i + seed) % lanes.length] ?? 0.5;
    const isAngry = i === angryLaneIdx;
    const startX = STAGE_WIDTH * lane;
    const drift = ((i + seed) % 2 === 0 ? 1 : -1) * (isAngry ? 30 : 75);
    const apexX = Math.max(220, Math.min(STAGE_WIDTH - 220, startX + drift));
    const apexY = 220 + ((i * 53 + seed * 29) % 130);
    slots.push({
      kind: isAngry ? 'angry' : 'common',
      startX,
      apexX,
      apexY,
      radius: isAngry ? 56 : 58,
    });
  }

  return slots;
}
