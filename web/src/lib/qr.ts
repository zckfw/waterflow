import { encode } from 'uqr';

export interface QrSvgMatrix {
  size: number;
  pathData: string;
}

export function buildLocalQrSvg(content: string): QrSvgMatrix {
  const result = encode(content, {
    ecc: 'M',
    border: 4,
  });

  const size = result.size;
  const parts: string[] = [];

  for (let y = 0; y < size; y += 1) {
    const row = result.data[y];
    if (!row) {
      continue;
    }
    for (let x = 0; x < size; x += 1) {
      if (row[x]) {
        parts.push(`M${x},${y}h1v1h-1z`);
      }
    }
  }

  return {
    size,
    pathData: parts.join(''),
  };
}
