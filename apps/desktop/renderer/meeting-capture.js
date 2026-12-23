"use strict";
/*
 * 마이크·컴퓨터 소리를 장치에서 바로 받아 16kHz 모노 16비트로 바꿔 0.1초씩 넘긴다.
 * 스피커 출력에 맞춰 도는 AudioContext 를 쓰지 않는다: 창이 뒤에 있거나 출력 장치가 빠지면 녹음이 느려져 소리가 빠질 수 있다.
 */
window.captureAudio = (stream, onPcm) => {
  const track = stream.getAudioTracks()[0];
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 500 }).readable.getReader();
  const RATE = 16000, CHUNK = 1600, TAPS = 48, PHASES = 32;
  let rate = 0, table = null, hist = new Float32Array(0), pos = 0; // hist 안에서 다음 출력 샘플의 위치
  let out = new Int16Array(CHUNK), n = 0, total = 0, t0 = null;
  const push = (v) => {
    out[n++] = Math.max(-1, Math.min(1, v)) * 32767;
    total++;
    if (n === CHUNK) { onPcm(out.buffer); out = new Int16Array(CHUNK); n = 0; }
  };
  /** 16kHz 로 줄일 때 높은 소리가 섞여 들지 않게 거르는 필터 */
  const setup = (r) => {
    rate = r; hist = new Float32Array(TAPS); pos = TAPS / 2;
    const cut = Math.min(0.5, (0.45 * RATE) / r);
    table = Array.from({ length: PHASES }, (_, p) => {
      const row = Float32Array.from({ length: TAPS }, (_, i) => {
        const x = i - TAPS / 2 + 1 - p / PHASES;
        const sinc = x === 0 ? 2 * cut : Math.sin(2 * Math.PI * cut * x) / (Math.PI * x);
        return sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / (TAPS / 2 + 1)));
      });
      const sum = row.reduce((a, b) => a + b, 0);
      return row.map((v) => v / sum);
    });
  };
  const feed = (x, r) => {
    if (r === RATE) { for (const v of x) push(v); return; }
    if (r !== rate) setup(r);
    const h = new Float32Array(hist.length + x.length);
    h.set(hist); h.set(x, hist.length);
    const step = r / RATE;
    for (; pos + TAPS / 2 + 1 < h.length; pos += step) {
      let i = Math.floor(pos), p = Math.round((pos - i) * PHASES);
      if (p === PHASES) { p = 0; i++; }
      const row = table[p], from = i - TAPS / 2 + 1;
      let v = 0;
      for (let k = 0; k < TAPS; k++) v += h[from + k] * row[k];
      push(v);
    }
    const keep = Math.max(0, Math.floor(pos) - TAPS / 2);
    hist = h.slice(keep);
    pos -= keep;
  };
  void (async () => {
    for (;;) {
      const { value: d, done } = await reader.read();
      if (done) return;
      const len = d.numberOfFrames, mono = new Float32Array(len), one = new Float32Array(len);
      for (let c = 0; c < d.numberOfChannels; c++) {
        d.copyTo(one, { planeIndex: c, format: "f32-planar" });
        for (let i = 0; i < len; i++) mono[i] += one[i] / d.numberOfChannels;
      }
      // 장치가 소리를 주지 않은 동안은 조용한 소리로 채워 시각이 어긋나지 않게 한다
      t0 ??= d.timestamp;
      const lag = Math.round(((d.timestamp - t0) / 1e6) * RATE) - total;
      if (lag > RATE * 0.3) for (let i = 0; i < lag; i++) push(0);
      feed(mono, d.sampleRate);
      d.close();
    }
  })().catch(() => {});
  return { stop: () => reader.cancel().catch(() => {}) };
};
