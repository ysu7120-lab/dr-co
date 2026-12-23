/** 녹음 형식: 16kHz 모노 16비트 PCM(받아쓰기 모델이 받는 형식 그대로) */
export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SEC = SAMPLE_RATE * 2;

export function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(BYTES_PER_SEC, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** 소리 크기(0~1) */
export function rms(b: Buffer, from = 0, to = b.length): number {
  let s = 0;
  let n = 0;
  for (let i = from; i + 1 < to; i += 2) {
    const v = b.readInt16LE(i) / 32768;
    s += v * v;
    n++;
  }
  return n ? Math.sqrt(s / n) : 0;
}

/** 말이 있는 곳을 가늠하는 단위(0.1초) */
export const FRAME = BYTES_PER_SEC / 10;

/** 0.1초마다의 소리 크기. 남는 자투리는 버린다 */
export function levels(b: Buffer): number[] {
  return Array.from({ length: Math.floor(b.length / FRAME) }, (_, i) => rms(b, i * FRAME, (i + 1) * FRAME));
}

/**
 * 이보다 크면 말소리로 본다. 최근 소리의 조용한 쪽(바탕 소음)에서 정하되,
 * 쉬지 않고 말한 구간에서 말소리가 통째로 조용하다고 판정되지 않게 큰 쪽에도 묶는다.
 */
export function voiceThreshold(recent: number[]): number {
  if (!recent.length) return 0.0015;
  const s = [...recent].sort((a, b) => a - b);
  const q = (p: number) => s[Math.floor((s.length - 1) * p)] as number;
  return Math.max(0.0015, Math.min(q(0.1) * 3, 0.02, Math.max(q(0.95) * 0.3, q(0.1) * 1.5)));
}

export interface Endpoint {
  /** 여기까지는 말이 없다(받아쓰지 않고 넘긴다). from 이면 없음 */
  skip: number;
  /** 여기까지 확정해서 받아쓴다. 아직 확정할 곳이 없으면 null */
  cut: number | null;
}

/**
 * 말이 멈추는 곳을 찾는다. 위치는 모두 프레임(0.1초) 번호.
 * - 말이 pause 만큼 끊기면 그 조용한 곳에서 자른다(밀려 있으면 max 안에서 가장 뒤의 끊긴 곳까지 한 번에).
 * - 끊기지 않고 force 를 넘으면 max 안의 뒤쪽 4초에서 가장 조용한 곳을 자른다.
 * - flush(녹음이 끝남)면 남은 것을 모두 확정한다.
 */
export function endpoint(lv: number[], from: number, o: { thr: number; pause: number; force: number; max: number; flush: boolean }): Endpoint {
  const end = lv.length;
  const loud = (i: number) => (lv[i] as number) >= o.thr;
  let first = from;
  while (first < end && !loud(first)) first++;
  // 말소리가 아직 없다: 말머리가 잘리지 않게 끝의 0.5초만 남긴다
  if (first === end) return { skip: o.flush ? end : Math.max(from, end - 5), cut: null };
  const skip = first - from > 8 ? first - 3 : from;
  const limit = Math.min(end, skip + o.max);
  let cut: number | null = null;
  let quiet = 0;
  for (let i = first; i < limit; i++) {
    quiet = loud(i) ? 0 : quiet + 1;
    if (quiet === o.pause) cut = i - o.pause + 4; // 말끝 0.3초를 남긴다
  }
  if (o.flush && end <= skip + o.max) return { skip, cut: end };
  if (cut === null && (o.flush || end - skip >= o.force)) {
    let low = Infinity;
    for (let i = Math.max(first + 1, limit - 40); i + 1 < limit; i++) {
      const e = (lv[i - 1] as number) + (lv[i] as number) + (lv[i + 1] as number);
      if (e < low) { low = e; cut = i; }
    }
    cut ??= limit;
  }
  return { skip, cut };
}

/**
 * 말 중간을 자르지 않게, 뒤쪽 8초 안에서 가장 조용한 0.3초의 가운데에서 자른다.
 * 돌려주는 값은 바이트 위치(짝수).
 */
export function cutPoint(b: Buffer): number {
  const win = Math.round(BYTES_PER_SEC * 0.3) & ~1;
  if (b.length <= win * 2) return b.length & ~1;
  const step = win >> 1 & ~1;
  let best = b.length & ~1;
  let low = Infinity;
  for (let at = Math.max(win, b.length - BYTES_PER_SEC * 8) & ~1; at + win <= b.length; at += step) {
    const e = rms(b, at, at + win);
    if (e < low) { low = e; best = (at + (win >> 1)) & ~1; }
  }
  return best;
}
