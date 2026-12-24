/*
 * GPU 받아쓰기 프로세스. 모델을 한 번 올려 두고 소리 조각이 올 때마다 바로 받아쓴다.
 * 앱과 다른 프로세스로 돌려, 그래픽 드라이버 문제로 죽어도 녹음은 계속된다.
 * 인자: 모델 폴더, 모델 파일 이름, 말소리 판별(VAD) 파일 이름
 */
import { TranscribeModel } from "transcribe-cpp";

const [, , dir, name, vadName] = process.argv;
const send = (m) => process.send?.(m);
process.on("disconnect", () => process.exit(0)); // 앱이 꺼지면 함께 끝난다

try {
  process.chdir(dir); // 한글이 든 경로를 라이브러리에 넘기지 않는다
  const model = await TranscribeModel.load(name);
  const d = model.device;
  if (d.deviceType !== "gpu" && d.deviceType !== "igpu") {
    send({ ready: false, why: "GPU 가 없다" });
  } else {
    const vad = (await TranscribeModel.load(vadName, { backend: "cpu" })).createVadSession();
    // 단어장은 prompt 로 준다. vocabulary 옵션은 같은 효과에 8배 느렸다
    const run = async (pcm, hint) => (await model.transcribe(pcm, { language: "ko", timestamps: "segment", ...(hint ? { prompt: hint } : {}) })).segments.map((s) => ({ t0: s.t0Ms, t1: s.t1Ms, text: s.text }));
    await run(new Float32Array(16000)); // 첫 계산에만 걸리는 준비를 말이 시작되기 전에 끝낸다
    const t = performance.now();
    await run(new Float32Array(16000));
    send({ ready: true, device: d.description || d.name, passMs: Math.round(performance.now() - t) });
    process.on("message", async ({ id, pcm, hint }) => {
      try {
        const b = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        const f = new Float32Array(b.length >> 1);
        for (let i = 0; i < f.length; i++) f[i] = b.readInt16LE(i * 2) / 32768;
        // 말소리가 없는 소리(침묵, 키보드, 기침)를 주면 모델이 "감사합니다" 같은 말을 지어낸다
        const { segments } = await vad.run(f, { minSpeechMs: 100 });
        send({ id, said: segments.length ? await run(f, hint) : [] });
      } catch (e) { send({ id, error: String(e?.message ?? e) }); }
    });
  }
} catch (e) { send({ ready: false, why: String(e?.message ?? e) }); }
