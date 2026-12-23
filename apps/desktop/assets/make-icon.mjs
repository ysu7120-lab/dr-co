// 트레이 아이콘(32x32)과 설치 파일 아이콘(256x256) PNG 를 직접 만든다: 하늘색 원 안에 흰 점
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const b = Buffer.alloc(8 + d.length + 4); b.writeUInt32BE(d.length, 0); b.write(t, 4, "ascii"); d.copy(b, 8); b.writeUInt32BE(crc(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
function png(W) {
  const rows = [];
  const c = (W - 1) / 2, rOut = (14 / 32) * W, rIn = (5 / 32) * W;
  for (let y = 0; y < W; y++) {
    const row = [0];
    for (let x = 0; x < W; x++) {
      const d = Math.hypot(x - c, y - c);
      if (d <= rOut) row.push(...(d <= rIn ? [255, 255, 255, 255] : [2, 119, 189, 255]));
      else row.push(0, 0, 0, 0);
    }
    rows.push(Buffer.from(row));
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(W, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
writeFileSync(new URL("./tray.png", import.meta.url), png(32));
writeFileSync(new URL("./icon.png", import.meta.url), png(256));
