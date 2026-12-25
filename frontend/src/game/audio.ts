// Escala pentatônica sutil para combos sem parecer bip sintético.
const COMBO_PENTATONIC_HZ = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66, 1318.51];

// Motor de foley procedural via Web Audio API: corte de lâmina no ar (slash), impacto físico de corte,
// tick mecânico de contagem e clique tátil — sem arquivos MP3 externos.
export class GameAudio {
  private ctx: AudioContext | null = null;
  private master: DynamicsCompressorNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private lastWhooshAt = 0;
  private autoUnlockAttached = false;

  constructor() {
    this.attachAutoUnlock();
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(next: boolean): void {
    this.muted = next;
    if (!next) {
      this.unlock();
    }
  }

  attachAutoUnlock(): void {
    if (this.autoUnlockAttached || typeof window === 'undefined') {
      return;
    }
    this.autoUnlockAttached = true;
    window.addEventListener('pointerdown', this.handleGestureUnlock, true);
    window.addEventListener('keydown', this.handleGestureUnlock, true);
  }

  private detachAutoUnlock(): void {
    if (!this.autoUnlockAttached || typeof window === 'undefined') {
      return;
    }
    this.autoUnlockAttached = false;
    window.removeEventListener('pointerdown', this.handleGestureUnlock, true);
    window.removeEventListener('keydown', this.handleGestureUnlock, true);
  }

  private readonly handleGestureUnlock = (): void => {
    this.unlock();
    if (this.ctx && this.ctx.state === 'running') {
      this.detachAutoUnlock();
    }
  };

  unlock(): void {
    if (typeof window === 'undefined') {
      return;
    }
    const AudioCtor =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) {
      return;
    }
    if (!this.ctx) {
      try {
        const ctx = new AudioCtor();
        const compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -14;
        compressor.knee.value = 18;
        compressor.ratio.value = 4;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.14;
        compressor.connect(ctx.destination);

        this.ctx = ctx;
        this.master = compressor;
        this.noiseBuffer = buildNoiseBuffer(ctx, 1.5);
      } catch {
        return;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
  }

  private getReadyGraph(): {
    ctx: AudioContext;
    out: AudioNode;
    noise: AudioBuffer;
  } | null {
    if (this.muted) {
      return null;
    }
    if (!this.ctx) {
      this.unlock();
    }
    if (!this.ctx || !this.master || !this.noiseBuffer) {
      return null;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    if (this.ctx.state !== 'running') {
      return null;
    }
    return { ctx: this.ctx, out: this.master, noise: this.noiseBuffer };
  }

  // Som de lâmina cortando o ar (katana swish com varredura Doppler dupla + leve fio metálico).
  playWhoosh(intensity = 1): void {
    const graph = this.getReadyGraph();
    if (!graph) {
      return;
    }
    const nowMs = performance.now();
    if (nowMs - this.lastWhooshAt < 120) {
      return;
    }
    this.lastWhooshAt = nowMs;

    const { ctx, out, noise } = graph;
    const now = ctx.currentTime;
    const jitter = 0.92 + Math.random() * 0.16;
    const clamped = Math.max(0.7, Math.min(1.5, intensity));
    const duration = 0.155;
    const offset = Math.random() * 1.1;

    // Camada 1: massa de ar cortada (varredura grave -> agudo -> grave).
    const bodySrc = ctx.createBufferSource();
    bodySrc.buffer = noise;

    const bodyFilter = ctx.createBiquadFilter();
    bodyFilter.type = 'bandpass';
    bodyFilter.Q.value = 2.1;
    bodyFilter.frequency.setValueAtTime(340 * jitter, now);
    bodyFilter.frequency.exponentialRampToValueAtTime((1350 + clamped * 480) * jitter, now + 0.042);
    bodyFilter.frequency.exponentialRampToValueAtTime(420 * jitter, now + duration);

    const bodyGain = ctx.createGain();
    bodyGain.gain.setValueAtTime(0.0001, now);
    bodyGain.gain.linearRampToValueAtTime(0.24 * clamped, now + 0.018);
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    bodySrc.connect(bodyFilter);
    bodyFilter.connect(bodyGain);
    bodyGain.connect(out);
    bodySrc.start(now, offset, duration + 0.02);

    // Camada 2: fio de aço cortando o vento (agudo suave e rápido).
    const edgeSrc = ctx.createBufferSource();
    edgeSrc.buffer = noise;

    const edgeFilter = ctx.createBiquadFilter();
    edgeFilter.type = 'highpass';
    edgeFilter.frequency.setValueAtTime(2900 * jitter, now);
    edgeFilter.Q.value = 1.1;

    const edgeGain = ctx.createGain();
    edgeGain.gain.setValueAtTime(0.0001, now);
    edgeGain.gain.linearRampToValueAtTime(0.055 * clamped, now + 0.012);
    edgeGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);

    edgeSrc.connect(edgeFilter);
    edgeFilter.connect(edgeGain);
    edgeGain.connect(out);
    edgeSrc.start(now, (offset + 0.35) % 1.1, 0.13);
  }

  // Som físico de corte (cisalhamento nítido "TSHK!" + impacto seco + brilho sutil de combo).
  playSlice(comboCount: number): void {
    const graph = this.getReadyGraph();
    if (!graph) {
      return;
    }
    const { ctx, out, noise } = graph;
    const now = ctx.currentTime;
    const jitter = 0.94 + Math.random() * 0.12;
    const offset = Math.random() * 1.1;

    // Camada 1: transiente de corte afiado (ruído filtrado caindo rápido de 3.6 kHz -> 950 Hz).
    const shearSrc = ctx.createBufferSource();
    shearSrc.buffer = noise;

    const shearFilter = ctx.createBiquadFilter();
    shearFilter.type = 'bandpass';
    shearFilter.Q.value = 1.4;
    shearFilter.frequency.setValueAtTime(3600 * jitter, now);
    shearFilter.frequency.exponentialRampToValueAtTime(950 * jitter, now + 0.055);

    const shearGain = ctx.createGain();
    shearGain.gain.setValueAtTime(0.0001, now);
    shearGain.gain.linearRampToValueAtTime(0.32, now + 0.004);
    shearGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.068);

    shearSrc.connect(shearFilter);
    shearFilter.connect(shearGain);
    shearGain.connect(out);
    shearSrc.start(now, offset, 0.08);

    // Camada 2: estalo encorpado de divisão (queda rápida de 310 Hz -> 82 Hz).
    const popOsc = ctx.createOscillator();
    popOsc.type = 'sine';
    popOsc.frequency.setValueAtTime(310 * jitter, now);
    popOsc.frequency.exponentialRampToValueAtTime(82, now + 0.055);

    const popGain = ctx.createGain();
    popGain.gain.setValueAtTime(0.0001, now);
    popGain.gain.linearRampToValueAtTime(0.24, now + 0.003);
    popGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.065);

    popOsc.connect(popGain);
    popGain.connect(out);
    popOsc.start(now);
    popOsc.stop(now + 0.075);

    // Camada 3: brilho sutil de aço/esmalte em escala pentatônica (muito suave para não virar bip).
    const noteHz =
      COMBO_PENTATONIC_HZ[Math.min(COMBO_PENTATONIC_HZ.length - 1, Math.max(0, comboCount - 1))] ??
      523.25;
    const shimmer = ctx.createOscillator();
    shimmer.type = 'triangle';
    shimmer.frequency.setValueAtTime(noteHz * 2, now);

    const shimmerLP = ctx.createBiquadFilter();
    shimmerLP.type = 'lowpass';
    shimmerLP.frequency.value = 2800;

    const shimmerGain = ctx.createGain();
    shimmerGain.gain.setValueAtTime(0.0001, now);
    shimmerGain.gain.linearRampToValueAtTime(0.048, now + 0.006);
    shimmerGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);

    shimmer.connect(shimmerLP);
    shimmerLP.connect(shimmerGain);
    shimmerGain.connect(out);
    shimmer.start(now);
    shimmer.stop(now + 0.12);
  }

  // Bônus de precisão: corte duplo + acorde cristalino curto e contido.
  playPrecisionBonus(): void {
    const graph = this.getReadyGraph();
    if (!graph) {
      return;
    }
    const { ctx, out } = graph;
    const now = ctx.currentTime;
    const chord = [783.99, 1174.66];

    for (let i = 0; i < chord.length; i += 1) {
      const freq = chord[i] ?? 783.99;
      const t = now + i * 0.035;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2600;

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.09, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);

      osc.connect(lp);
      lp.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + 0.24);
    }
  }

  // Impacto em alvo de perigo: baque metálico seco + sub grave (sem zumbido de serra).
  playDangerHit(): void {
    const graph = this.getReadyGraph();
    if (!graph) {
      return;
    }
    const { ctx, out, noise } = graph;
    const now = ctx.currentTime;

    const crunchSrc = ctx.createBufferSource();
    crunchSrc.buffer = noise;

    const crunchFilter = ctx.createBiquadFilter();
    crunchFilter.type = 'bandpass';
    crunchFilter.Q.value = 1.3;
    crunchFilter.frequency.setValueAtTime(780, now);
    crunchFilter.frequency.exponentialRampToValueAtTime(140, now + 0.19);

    const crunchGain = ctx.createGain();
    crunchGain.gain.setValueAtTime(0.0001, now);
    crunchGain.gain.linearRampToValueAtTime(0.28, now + 0.006);
    crunchGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.21);

    crunchSrc.connect(crunchFilter);
    crunchFilter.connect(crunchGain);
    crunchGain.connect(out);
    crunchSrc.start(now, Math.random() * 0.8, 0.23);

    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(125, now);
    thud.frequency.exponentialRampToValueAtTime(38, now + 0.22);

    const thudGain = ctx.createGain();
    thudGain.gain.setValueAtTime(0.0001, now);
    thudGain.gain.linearRampToValueAtTime(0.32, now + 0.005);
    thudGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);

    thud.connect(thudGain);
    thudGain.connect(out);
    thud.start(now);
    thud.stop(now + 0.26);
  }

  // Tick mecânico seco estilo relógio (3, 2, 1) + saque rápido de lâmina no GO!
  playCountdownTick(step: 3 | 2 | 1 | 0): void {
    const graph = this.getReadyGraph();
    if (!graph) {
      return;
    }
    const { ctx, out, noise } = graph;
    const now = ctx.currentTime;

    if (step === 0) {
      this.playWhoosh(1.2);
      this.playPrecisionBonus();
      return;
    }

    // Estalo percussivo curto (woodblock / tick tátil).
    const clickSrc = ctx.createBufferSource();
    clickSrc.buffer = noise;

    const clickFilter = ctx.createBiquadFilter();
    clickFilter.type = 'bandpass';
    clickFilter.Q.value = 5.0;
    clickFilter.frequency.value = step === 1 ? 1550 : 1220;

    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(0.0001, now);
    clickGain.gain.linearRampToValueAtTime(0.22, now + 0.002);
    clickGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.032);

    clickSrc.connect(clickFilter);
    clickFilter.connect(clickGain);
    clickGain.connect(out);
    clickSrc.start(now, Math.random() * 0.8, 0.04);

    const tap = ctx.createOscillator();
    tap.type = 'sine';
    tap.frequency.setValueAtTime(step === 1 ? 1020 : 840, now);
    tap.frequency.exponentialRampToValueAtTime(step === 1 ? 740 : 580, now + 0.028);

    const tapGain = ctx.createGain();
    tapGain.gain.setValueAtTime(0.0001, now);
    tapGain.gain.linearRampToValueAtTime(0.11, now + 0.002);
    tapGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);

    tap.connect(tapGain);
    tapGain.connect(out);
    tap.start(now);
    tap.stop(now + 0.04);
  }

  // Clique tátil curto ao selecionar botões na tela pelo iPhone.
  playUiClick(): void {
    const graph = this.getReadyGraph();
    if (!graph) {
      return;
    }
    const { ctx, out } = graph;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1450, now);
    osc.frequency.exponentialRampToValueAtTime(680, now + 0.016);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.08, now + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);

    osc.connect(gain);
    gain.connect(out);
    osc.start(now);
    osc.stop(now + 0.024);
  }

  dispose(): void {
    this.detachAutoUnlock();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.master = null;
      this.noiseBuffer = null;
    }
  }
}

function buildNoiseBuffer(ctx: AudioContext, durationSec: number): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // Ruído branco com leve filtro rosa para soar mais natural e menos áspero.
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let i = 0; i < length; i += 1) {
    const white = Math.random() * 2 - 1;
    b0 = 0.997 * b0 + white * 0.029;
    b1 = 0.985 * b1 + white * 0.032;
    b2 = 0.95 * b2 + white * 0.048;
    data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.48) * 0.7));
  }
  return buffer;
}

// Instância compartilhada desbloqueada no primeiro gesto do usuário no PC.
export const sharedGameAudio = new GameAudio();
