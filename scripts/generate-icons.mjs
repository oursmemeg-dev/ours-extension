/**
 * Zero-dependency PNG generator for `ours-extension` icons (16x16, 48x48, 128x128).
 * Renders a crisp dark rounded badge (#0B0E14) with a golden lightning bolt (#FFD21F).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, '../icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function pointInPolygon(nx, ny, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > ny !== yj > ny && nx < ((xj - xi) * (ny - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

const BOLT_POLY = [
  [0.58, 0.14],
  [0.26, 0.54],
  [0.47, 0.54],
  [0.40, 0.86],
  [0.74, 0.45],
  [0.53, 0.45],
];

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const radius = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (1 + size * 4);
    raw[rowOffset] = 0; // filter type 0 (None)
    for (let x = 0; x < size; x++) {
      const px = rowOffset + 1 + x * 4;
      const cx = Math.max(radius, Math.min(size - radius, x + 0.5));
      const cy = Math.max(radius, Math.min(size - radius, y + 0.5));
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (dist > radius + 0.5) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const isBolt = pointInPolygon(nx, ny, BOLT_POLY);
      const isBorder = dist > radius - Math.max(1, size * 0.05);
      if (isBolt || isBorder) {
        // #FFD21F
        raw[px] = 0xff;
        raw[px + 1] = 0xd2;
        raw[px + 2] = 0x1f;
        raw[px + 3] = 0xff;
      } else {
        // #0B0E14
        raw[px] = 0x0b;
        raw[px + 1] = 0x0e;
        raw[px + 2] = 0x14;
        raw[px + 3] = 0xff;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(ICONS_DIR, `icon${size}.png`), renderIconPng(size));
}
console.log('Generated icons/icon16.png, icon48.png, icon128.png');
