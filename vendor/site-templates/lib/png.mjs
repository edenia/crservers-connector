// Recolours a palette PNG without unpacking its picture: only the list of colours changes.

const crc = (buf) => {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
};

/** `colorAt(share)` gives "#rrggbb" for each grey of the picture: 0 for its darkest, 1 for its lightest. */
export function recolorPng(png, colorAt) {
  const out = Buffer.from(png);
  for (let at = 8; at < out.length; ) {
    const size = out.readUInt32BE(at);
    if (out.toString('latin1', at + 4, at + 8) === 'PLTE') {
      const colors = out.subarray(at + 8, at + 8 + size);
      const grays = Array.from({ length: size / 3 }, (_, i) => colors[i * 3]);
      const [min, max] = [Math.min(...grays), Math.max(...grays)];
      grays.forEach((g, i) => Buffer.from(colorAt((g - min) / (max - min || 1)).slice(1), 'hex').copy(colors, i * 3));
      out.writeUInt32BE(crc(out.subarray(at + 4, at + 8 + size)), at + 8 + size);
      return out;
    }
    at += size + 12;
  }
  throw new Error('the PNG has no palette');
}
