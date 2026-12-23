import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 앱에 함께 넣는 받아쓰기 파일. 버전과 해시를 고정한다. 모두 MIT 라이선스.
 * 설치 파일을 만들 때 apps/desktop/whisper-files.mjs 가 해시를 확인해 넣는다. 사용자가 따로 받는 것은 없다.
 */
export const WHISPER_FILES = {
  /** GPU 가 없는 PC 에서 쓰는 도구 */
  tool: {
    name: "whisper-bin-x64.zip",
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip",
    bytes: 8_194_445,
    sha256: "49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a",
  },
  model: {
    name: "ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
    bytes: 574_041_195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
  },
  vad: {
    name: "ggml-silero-v6.2.0.bin",
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin",
    bytes: 885_098,
    sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
  },
};

export interface WhisperPaths { dir: string; exe: string; model: string; vad: string }
export function whisperPaths(dir: string): WhisperPaths {
  return { dir, exe: join(dir, "bin", "whisper-cli.exe"), model: join(dir, WHISPER_FILES.model.name), vad: join(dir, WHISPER_FILES.vad.name) };
}
/** 앱과 함께 온 파일이 온전히 있는가 */
export function whisperReady(p: WhisperPaths): boolean {
  const have = (f: string, bytes: number) => existsSync(f) && statSync(f).size === bytes;
  return existsSync(p.exe) && have(p.model, WHISPER_FILES.model.bytes) && have(p.vad, WHISPER_FILES.vad.bytes);
}
