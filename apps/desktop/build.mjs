// 메인·프리로드를 하나씩의 CommonJS 파일로 묶는다. Agent SDK 는 런타임에 node_modules 에서 읽는다.
import { build } from "esbuild";
const common = { bundle: true, platform: "node", format: "cjs", target: "node24", sourcemap: true, logLevel: "info", external: ["electron", "@anthropic-ai/claude-agent-sdk"] };
await build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/main.cjs" });
await build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist/preload.cjs" });
