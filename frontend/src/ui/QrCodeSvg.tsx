import { useMemo } from 'react';
import { buildLocalQrSvg } from '../core/qr';

interface QrCodeSvgProps {
  value: string;
}

export function QrCodeSvg({ value }: QrCodeSvgProps) {
  const qr = useMemo(() => buildLocalQrSvg(value), [value]);

  return (
    <div className="qr-frame" role="img" aria-label="QR code to pair your iPhone with waterflow">
      <svg
        className="qr-svg"
        viewBox={`0 0 ${qr.size} ${qr.size}`}
        shapeRendering="crispEdges"
        focusable="false"
        aria-hidden="true"
      >
        <rect width={qr.size} height={qr.size} fill="#ffffff" />
        <path d={qr.pathData} fill="#000000" />
      </svg>
    </div>
  );
}
