// 시스템 반응성 측정용: 10ms 간격 타이머가 얼마나 늦게 깨어나는지 잰다.
// 색인과 별개의 프로세스에서 돌며, 색인이 다른 프로그램의 CPU·디스크 사용에 끼치는 영향을 대신 보여 준다.
// 사용: node jitter-probe.mjs <결과 파일> [고정 초 | 중지 파일 경로]
import { existsSync, writeFileSync } from "node:fs";
const [out, arg] = process.argv.slice(2);
const fixed = /^\d+$/.test(arg ?? "") ? Number(arg) * 1000 : null;
const stopFile = fixed === null ? arg : null;
const lags = [];
let expected = performance.now() + 10;
const start = performance.now();
const timer = setInterval(() => {
  const now = performance.now();
  lags.push(Math.max(0, now - expected));
  expected = now + 10;
  const done = fixed !== null ? now - start >= fixed : stopFile && existsSync(stopFile);
  if (done) {
    clearInterval(timer);
    const s = [...lags].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
    writeFileSync(out, JSON.stringify({ samples: s.length, seconds: Math.round((now - start) / 1000), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), p99: +q(0.99).toFixed(1), max: +s[s.length - 1].toFixed(1), over100ms: s.filter((x) => x > 100).length, over250ms: s.filter((x) => x > 250).length }));
    process.exit(0);
  }
}, 10);
