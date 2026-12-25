// Camada de detecção de hardware, física analítica de mola e tokens calibrados
// (sincronizada a partir da biblioteca pessoal liquid-glass; adaptação MIT de unzoid/bilalgursen).

export type GlassTier = 'full' | 'lite' | 'css';

export interface SpringState {
  x: number;
  v: number;
}

export interface SpringConfig {
  omega: number;
  zeta: number;
}

export interface FaceMaterialTokens {
  shine: number;
  sheen: number;
  hairline: number;
}

export const FACE_TOKENS = {
  frostedDark: { shine: 0.275, sheen: 0.0825, hairline: 0.46 },
  hybridDark: { shine: 0.385, sheen: 0.105, hairline: 0.24 },
  clearDark: { shine: 0.25, sheen: 0.085, hairline: 0.34 },
} as const satisfies Record<string, FaceMaterialTokens>;

// Mola amortecida em forma fechada: estável em qualquer taxa de quadros, inclusive máquinas antigas.
export function stepSpring(
  spring: SpringState,
  target: number,
  config: SpringConfig,
  dt: number,
): boolean {
  const safeDt = Math.min(0.05, Math.max(0.0005, dt));
  const { omega, zeta } = config;
  const d = spring.x - target;

  if (zeta > 0.9995) {
    const b = spring.v + omega * d;
    const e = Math.exp(-omega * safeDt);
    spring.x = target + (d + b * safeDt) * e;
    spring.v = (spring.v - omega * b * safeDt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (spring.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * safeDt);
    const cos = Math.cos(wd * safeDt);
    const sin = Math.sin(wd * safeDt);
    const x = (d * cos + b * sin) * e;
    spring.x = target + x;
    spring.v = e * wd * (b * cos - d * sin) - zeta * omega * x;
  }

  const scale = Math.max(1, Math.abs(target));
  const settled = Math.abs(spring.x - target) < 5e-4 * scale && Math.abs(spring.v) < 0.005 * scale;
  if (settled) {
    spring.x = target;
    spring.v = 0;
  }
  return !settled;
}

// Resistência elástica estilo iOS para pequenos arrastos sobre botões de vidro.
export function rubberBand(offset: number, dimension: number, factor = 0.55): number {
  const abs = Math.abs(offset);
  const safeDim = Math.max(1, dimension);
  const res = (abs * factor * safeDim) / (safeDim + factor * abs);
  return offset < 0 ? -res : res;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

let cachedTier: GlassTier | null = null;

// Classifica o dispositivo uma única vez para degradar suavemente em hardware antigo ou GPU em software.
export function detectGlassTier(): GlassTier {
  if (cachedTier !== null) {
    return cachedTier;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 'css';
  }

  let gl: WebGL2RenderingContext | null = null;
  try {
    const probeCanvas = document.createElement('canvas');
    probeCanvas.width = 1;
    probeCanvas.height = 1;
    gl = probeCanvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      failIfMajorPerformanceCaveat: true,
    });
  } catch {
    gl = null;
  }

  if (!gl) {
    cachedTier = 'css';
    return cachedTier;
  }

  let isSoftware = false;
  try {
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugInfo) {
      const renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? '');
      if (
        /swiftshader|llvmpipe|softpipe|software|basic render driver|mesa offscreen/i.test(renderer)
      ) {
        isSoftware = true;
      }
    }
  } catch {
    // Ignora drivers que ocultam metadados de GPU.
  }

  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // Liberação opcional do contexto de sondagem.
  }

  if (isSoftware) {
    cachedTier = 'css';
    return cachedTier;
  }

  const cores =
    typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 4;
  const navWithMem = navigator as Navigator & { deviceMemory?: number };
  const mem = typeof navWithMem.deviceMemory === 'number' ? navWithMem.deviceMemory : 4;

  cachedTier = cores <= 2 || mem <= 2 ? 'lite' : 'full';
  return cachedTier;
}

export function recommendedDprCap(tier: GlassTier = detectGlassTier()): number {
  if (tier === 'full') {
    return 2.5;
  }
  if (tier === 'lite') {
    return 1.5;
  }
  return 1;
}
