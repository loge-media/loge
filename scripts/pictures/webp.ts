// An animated WebP from single ones. Chromium encodes the frames (canvas.toBlob); what is left is the container around
// them, so no image tool has to be installed. https://developers.google.com/speed/webp/docs/riff_container
const u24 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255]);

function chunk(id: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(id, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
}

/** The picture itself out of a still WebP, without what stands around it. */
function pictureOf(webp: Buffer): Buffer {
  for (let at = 12; at + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(at + 4);
    const id = webp.toString("latin1", at, at + 4);
    if (id === "VP8 " || id === "VP8L") return chunk(id, webp.subarray(at + 8, at + 8 + size));
    at += 8 + size + (size % 2);
  }
  throw new Error("a frame is no WebP picture");
}

export interface Frame {
  webp: Buffer;
  ms: number;
}

/** Plays `frames` over and over. All of them are opaque and as large as the whole picture. */
export function animate(frames: readonly Frame[], width: number, height: number): Buffer {
  const size = Buffer.concat([u24(width - 1), u24(height - 1)]);
  const body = Buffer.concat([
    Buffer.from("WEBP", "latin1"),
    chunk("VP8X", Buffer.concat([Buffer.from([0x02, 0, 0, 0]), size])),
    chunk("ANIM", Buffer.alloc(6)), // no background, no end
    ...frames.map((f) =>
      // at the top left corner; 0x02: replaces the frame before instead of blending with it
      chunk("ANMF", Buffer.concat([Buffer.alloc(6), size, u24(f.ms), Buffer.from([0x02]), pictureOf(f.webp)])),
    ),
  ]);
  return chunk("RIFF", body);
}
