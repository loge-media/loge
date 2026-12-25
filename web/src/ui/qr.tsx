// A QR code, made in the browser: what is in it goes to no service.
import { encode } from "uqr";

export function QrCode(p: { text: string; label: string }) {
  // the quiet border belongs to the code: without it many cameras do not find it
  const { data, size } = encode(p.text, { ecc: "M", border: 4 });
  const dark = data.flatMap((row, y) => row.flatMap((on, x) => (on ? [`M${x} ${y}h1v1h-1z`] : [])));
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={p.label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={dark.join("")} fill="#000" />
    </svg>
  );
}
