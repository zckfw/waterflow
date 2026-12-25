// Renderizador óptico de borda squircle Apple (0.8125) e brilho radial de toque (GLOW)
// em contexto WebGL 2 único compartilhado, 100% compatível com CSP restritiva (sem data: URLs).

import { detectGlassTier, type GlassTier } from './runtime';

export interface RimRenderParams {
  width: number;
  height: number;
  radius: number;
  dpr: number;
  shine: number;
  sheen: number;
  hairline: number;
  lightX: number;
  lightY: number;
  follow: number;
  glowX: number;
  glowY: number;
  glowRadius: number;
  glowStrength: number;
  rimTint?: readonly [number, number, number];
}

const RIM_VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
  vUv = vec2(corner.x, 1.0 - corner.y);
}
`;

const RIM_FRAG = `#version 300 es
precision highp float;

uniform vec2  uSize;
uniform float uRadius;
uniform float uDpr;
uniform float uShine;
uniform float uSheen;
uniform vec2  uLightDir;
uniform float uFollow;
uniform vec4  uGlow;
uniform vec3  uRimTint;

in vec2 vUv;
out vec4 fragColor;

vec2 squircleTurn(float s, float psi) {
  float from = 1.5707963 - 0.7853982 * s;
  if (s < 1e-3 || psi <= from) return vec2(1.0, 0.0);
  float span = 1.5707963 + atan(s) - from;
  float root = sqrt(1.0 + s * s);
  float m1 = s * root * span;
  float k1 = s * s * (-0.76417 + s * (0.00658 + s * (1.63745 - 0.77474 * s)));
  float k2 = s * s * (0.29963 + s * (-0.15395 + s * (0.60184 + 0.57503 * s)));
  float u = clamp((psi - from) / span, 0.0, 1.0);
  float v = 1.0 - u;
  float bump = u * u * v * v;
  float bumps = 2.0 * u * v * v - 2.0 * u * u * v;
  float at = 1.0 + u * u * ((3.0 - 2.0 * u) * (root - 1.0) + (u - 1.0) * m1) + k1 * bump + k2 * bump * u;
  float slope = u * (6.0 * v * (root - 1.0) + (3.0 * u - 2.0) * m1) + k1 * bumps + k2 * (bumps * u + bump);
  return vec2(at, slope / span);
}

float squircleSdf(vec2 p, vec2 b, float r) {
  r = min(r, min(b.x, b.y));
  vec2 q = abs(p) - b + r;
  float edge = max(q.x, q.y) - r;
  if (r < 1e-3) return edge;
  vec2 s = clamp(b / r - 1.0, 0.0, 0.8125);
  float span = length(q);
  if (span < 1e-4 || q.y < -s.y * q.x || q.x < -s.x * q.y) return edge;
  float phi = atan(q.y, q.x);
  bool top = phi > 0.7853982;
  vec2 turn = squircleTurn(top ? s.x : s.y, top ? phi : 1.5707963 - phi);
  float slope = turn.y / turn.x;
  return max((span - r * turn.x) * inversesqrt(1.0 + slope * slope), edge);
}

float faceCover(float d, float px) {
  return 1.0 - smoothstep(-0.8 * px, 0.8 * px, d);
}

float faceLine(float d, float width, float px) {
  float line = 7.0 * (faceCover(d - width * 0.173, px) + faceCover(d - width * 0.827, px))
             + 16.0 * faceCover(d - width * 0.5, px);
  return max(line / 30.0 - faceCover(d, px), 0.0);
}

void main() {
  vec2 halfSize = uSize * 0.5;
  vec2 p = vUv * uSize - halfSize;
  float px = 1.0 / max(uDpr, 1.0);
  float d = squircleSdf(p, halfSize, uRadius);
  float cover = faceCover(d, px);

  if (cover <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }

  float depth = max(-d, 0.0);
  float specAlpha = 0.0;
  float shadeAlpha = 0.0;

  if (depth < 18.0) {
    float e = max(0.5, px);
    vec2 n = normalize(vec2(
      squircleSdf(p + vec2(e, 0.0), halfSize, uRadius) - squircleSdf(p - vec2(e, 0.0), halfSize, uRadius),
      squircleSdf(p + vec2(0.0, e), halfSize, uRadius) - squircleSdf(p - vec2(0.0, e), halfSize, uRadius)
    ) + 1e-6);

    vec2 keyDir = normalize(mix(vec2(-0.52, -0.85), uLightDir, uFollow) + vec2(1e-4, 0.0));
    float facing = dot(n, keyDir);
    float flank = 1.0 - abs(facing);
    float bump = depth < 7.0 ? smoothstep(0.0, 7.0, depth) : 1.0 - smoothstep(7.0, 18.0, depth);
    shadeAlpha = 0.06 * (max(facing, 0.0) * bump + flank * (1.0 - smoothstep(5.0, 17.0, depth)));

    float cube = abs(facing * facing * facing);
    float dirGain = mix(facing > 0.0 ? 1.15 : 0.58, facing > 0.0 ? 1.85 : 0.48, uFollow);
    float lobe = min(1.0, (0.14 + 0.86 * cube) * dirGain);

    float rimStroke = faceLine(-d, 1.15, px) / max(cover, 1e-4);
    float innerSheen = max(1.0 - depth / 6.5, 0.0);
    innerSheen = innerSheen * innerSheen;

    specAlpha = clamp(uShine * lobe * rimStroke + uSheen * lobe * innerSheen, 0.0, 0.92);
  }

  float glowAlpha = 0.0;
  if (uGlow.w > 0.002) {
    vec2 localPx = vUv * uSize;
    vec2 gd = (localPx - uGlow.xy) / max(uGlow.z, 1.0);
    glowAlpha = uGlow.w * exp(-dot(gd, gd) * 1.15);
  }

  float bright = clamp(specAlpha + glowAlpha * (1.0 - specAlpha * 0.5), 0.0, 0.95);
  float totalAlpha = clamp(bright + shadeAlpha * (1.0 - bright), 0.0, 1.0);
  if (totalAlpha <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }

  vec3 color = (uRimTint * bright) / totalAlpha;
  fragColor = vec4(color, totalAlpha * cover);
}
`;

const UNIFORMS = [
  'uSize',
  'uRadius',
  'uDpr',
  'uShine',
  'uSheen',
  'uLightDir',
  'uFollow',
  'uGlow',
  'uRimTint',
] as const;

type RimUniform = (typeof UNIFORMS)[number];

class SharedRimWebGL {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  private program: WebGLProgram | null = null;
  private locations: Partial<Record<RimUniform, WebGLUniformLocation | null>> = {};
  private maxDim = 2048;

  private readonly onLost = (event: Event) => {
    event.preventDefault();
    this.program = null;
    this.locations = {};
  };

  private readonly onRestored = () => {
    this.build();
  };

  constructor() {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL 2 unavailable.');
    }
    this.canvas = canvas;
    this.gl = gl;
    gl.getExtension('KHR_parallel_shader_compile');
    const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | null;
    const d0 = dims?.[0];
    const d1 = dims?.[1];
    if (d0 && d1) {
      this.maxDim = Math.max(512, Math.min(d0, d1, 2048));
    }
    this.build();
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.onRestored);
  }

  private build(): void {
    const { gl } = this;
    const compile = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type);
      if (!shader) {
        throw new Error('Rim shader allocation failed.');
      }
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        throw new Error('Rim shader compile failed.');
      }
      return shader;
    };

    const program = gl.createProgram();
    if (!program) {
      throw new Error('Rim program allocation failed.');
    }
    const vs = compile(gl.VERTEX_SHADER, RIM_VERT);
    const fs = compile(gl.FRAGMENT_SHADER, RIM_FRAG);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      throw new Error('Rim program link failed.');
    }
    this.program = program;
    this.activateProgram(program);
    for (const name of UNIFORMS) {
      this.locations[name] = gl.getUniformLocation(program, name);
    }
  }

  private activateProgram(program: WebGLProgram): void {
    const fn = this.gl.useProgram.bind(this.gl);
    fn(program);
  }

  drawTo(
    target: HTMLCanvasElement,
    ctx2d: CanvasRenderingContext2D,
    params: RimRenderParams,
  ): boolean {
    const { gl, program } = this;
    if (!program || gl.isContextLost()) {
      return false;
    }

    const w = Math.max(1, Math.min(target.width, this.maxDim));
    const h = Math.max(1, Math.min(target.height, this.maxDim));
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.min(Math.max(this.canvas.width, w), this.maxDim);
      this.canvas.height = Math.min(Math.max(this.canvas.height, h), this.maxDim);
    }

    const viewportY = this.canvas.height - h;
    gl.viewport(0, viewportY, w, h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, viewportY, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.activateProgram(program);

    const loc = this.locations;
    if (loc.uSize) gl.uniform2f(loc.uSize, params.width, params.height);
    if (loc.uRadius) gl.uniform1f(loc.uRadius, params.radius);
    if (loc.uDpr) gl.uniform1f(loc.uDpr, params.dpr);
    if (loc.uShine) gl.uniform1f(loc.uShine, params.shine);
    if (loc.uSheen) gl.uniform1f(loc.uSheen, params.sheen);
    if (loc.uLightDir) gl.uniform2f(loc.uLightDir, params.lightX, params.lightY);
    if (loc.uFollow) gl.uniform1f(loc.uFollow, params.follow);
    if (loc.uGlow) {
      gl.uniform4f(loc.uGlow, params.glowX, params.glowY, params.glowRadius, params.glowStrength);
    }
    const tint = params.rimTint ?? [1, 1, 1];
    if (loc.uRimTint) gl.uniform3f(loc.uRimTint, tint[0], tint[1], tint[2]);

    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    ctx2d.clearRect(0, 0, target.width, target.height);
    ctx2d.drawImage(this.canvas, 0, 0, w, h, 0, 0, target.width, target.height);
    return true;
  }
}

let sharedRimGl: SharedRimWebGL | null | undefined;

function getSharedRimGl(): SharedRimWebGL | null {
  if (sharedRimGl !== undefined) {
    return sharedRimGl;
  }
  try {
    sharedRimGl = new SharedRimWebGL();
  } catch {
    sharedRimGl = null;
  }
  return sharedRimGl;
}

// Fallback leve em Canvas 2D para dispositivos de nível 'lite' ou perda temporária de contexto.
function drawRimCanvas2D(
  target: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  params: RimRenderParams,
): void {
  const { width, height, dpr, shine, sheen, glowX, glowY, glowRadius, glowStrength } = params;
  const r = Math.max(0, Math.min(params.radius, Math.min(width, height) * 0.5));
  ctx.save();
  ctx.clearRect(0, 0, target.width, target.height);
  ctx.scale(dpr, dpr);

  const traceRounded = (inset: number): void => {
    const x = inset;
    const y = inset;
    const w = Math.max(0, width - inset * 2);
    const h = Math.max(0, height - inset * 2);
    const cr = Math.max(0, Math.min(r - inset, Math.min(w, h) * 0.5));
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, cr);
    } else {
      ctx.moveTo(x + cr, y);
      ctx.arcTo(x + w, y, x + w, y + h, cr);
      ctx.arcTo(x + w, y + h, x, y + h, cr);
      ctx.arcTo(x, y + h, x, y, cr);
      ctx.arcTo(x, y, x + w, y, cr);
      ctx.closePath();
    }
  };

  if (glowStrength > 0.002) {
    traceRounded(0);
    ctx.clip();
    const grad = ctx.createRadialGradient(glowX, glowY, 0, glowX, glowY, Math.max(12, glowRadius));
    grad.addColorStop(0, `rgba(255,255,255,${(glowStrength * 0.85).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  const rimGrad = ctx.createLinearGradient(0, 0, width, height);
  rimGrad.addColorStop(0, `rgba(255,255,255,${Math.min(0.85, shine * 1.1).toFixed(3)})`);
  rimGrad.addColorStop(0.42, `rgba(255,255,255,${(sheen * 0.32).toFixed(3)})`);
  rimGrad.addColorStop(0.62, `rgba(255,255,255,${(sheen * 0.22).toFixed(3)})`);
  rimGrad.addColorStop(1, `rgba(255,255,255,${Math.min(0.6, shine * 0.55).toFixed(3)})`);

  traceRounded(0.55);
  ctx.strokeStyle = rimGrad;
  ctx.lineWidth = 1.1;
  ctx.stroke();
  ctx.restore();
}

export function renderGlassRim(
  canvas: HTMLCanvasElement,
  params: RimRenderParams,
  tier: GlassTier = detectGlassTier(),
): void {
  if (tier === 'css' || params.width < 4 || params.height < 4) {
    return;
  }
  const targetW = Math.max(1, Math.round(params.width * params.dpr));
  const targetH = Math.max(1, Math.round(params.height * params.dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx2d = canvas.getContext('2d', { alpha: true });
  if (!ctx2d) {
    return;
  }
  if (tier === 'full') {
    const glBackend = getSharedRimGl();
    if (glBackend?.drawTo(canvas, ctx2d, params)) {
      return;
    }
  }
  drawRimCanvas2D(canvas, ctx2d, params);
}
