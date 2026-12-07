// Draws the app icon (build/icon.png): the arrow on a light rounded tile. No dependencies.
import { writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 512;
const SS = 3; // samples per pixel side, for smooth edges

const bez = (p0, p1, p2, p3, n = 24) =>
  Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n, u = 1 - t;
    return [0, 1].map((k) => u ** 3 * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t ** 3 * p3[k]);
  });
// The arrow, in a 120 x 150 box: two facets of the head, and the curved tail.
const shapes = [
  [[8, 75], [48, 42], [48, 82]],
  [[14, 80], [48, 86], [48, 108]],
  [[52, 60], ...bez([52, 60], [82, 52], [106, 66], [112, 98]), [52, 86]],
];
const scale = 3.1;
const place = ([x, y]) => [SIZE / 2 + (x - 60) * scale, SIZE / 2 + (y - 75) * scale];
const polys = shapes.map((s) => s.map(place));

const inside = (poly, px, py) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
};
const inTile = (x, y) => {
  const [a, b, r] = [16, 496, 112];
  if (x < a || x > b || y < a || y > b) return false;
  const cx = Math.min(Math.max(x, a + r), b - r), cy = Math.min(Math.max(y, a + r), b - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  for (let x = 0; x < SIZE; x++) {
    let tile = 0, arrow = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS, py = y + (sy + 0.5) / SS;
        if (!inTile(px, py)) continue;
        tile++;
        if (polys.some((p) => inside(p, px, py))) arrow++;
      }
    }
    const n = SS * SS;
    const t = (y - 16) / 480;
    const base = [255 - 43 * t, 255 - 46 * t, 255 - 51 * t]; // white to #d4d1cc
    const ink = [12, 11, 10];
    const o = y * (SIZE * 4 + 1) + 1 + x * 4;
    const mix = tile ? arrow / tile : 0;
    for (let k = 0; k < 3; k++) raw[o + k] = Math.round(base[k] * (1 - mix) + ink[k] * mix);
    raw[o + 3] = Math.round((tile / n) * 255);
  }
}

const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr.set([8, 6, 0, 0, 0], 8);
writeFileSync(
  new URL('../build/icon.png', import.meta.url),
  Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]),
);
console.log('wrote build/icon.png');
