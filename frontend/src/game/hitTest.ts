export interface Point2D {
  x: number;
  y: number;
}

export interface MovingDisc {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
}

export interface SliceHit {
  hit: boolean;
  /** Fração t em [0, 1] ao longo do segmento onde ocorreu o ponto mais próximo. */
  t: number;
  /** Ângulo do corte em radianos (atan2(dy, dx)). */
  angleRad: number;
  /** Distância mínima ao centro do alvo no referencial relativo. */
  distance: number;
}

// Colisão contínua entre o segmento da lâmina (p0 -> p1) e um disco em movimento,
// descontando o deslocamento do centro do botton no intervalo dtSec.
export function testSlashAgainstDisc(
  p0: Point2D,
  p1: Point2D,
  disc: MovingDisc,
  dtSec: number,
  halfBladeWidth: number,
): SliceHit {
  const bladeDx = p1.x - p0.x;
  const bladeDy = p1.y - p0.y;
  const angleRad = Math.atan2(bladeDy, bladeDx);

  // Centro do disco no início do intervalo [t0, t1].
  const startCx = disc.x - disc.vx * dtSec;
  const startCy = disc.y - disc.vy * dtSec;

  // Movimento relativo da ponta em relação ao centro do disco.
  const relStartX = p0.x - startCx;
  const relStartY = p0.y - startCy;
  const relDx = bladeDx - disc.vx * dtSec;
  const relDy = bladeDy - disc.vy * dtSec;

  const segLenSq = relDx * relDx + relDy * relDy;
  let t = 0;
  if (segLenSq > 1e-8) {
    t = Math.max(0, Math.min(1, -(relStartX * relDx + relStartY * relDy) / segLenSq));
  }

  const closestX = relStartX + relDx * t;
  const closestY = relStartY + relDy * t;
  const distSq = closestX * closestX + closestY * closestY;
  const hitRadius = disc.radius + halfBladeWidth;

  return {
    hit: distSq <= hitRadius * hitRadius,
    t,
    angleRad,
    distance: Math.sqrt(distSq),
  };
}
