import { join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * 앱을 띄우는 명령. 기본은 개발 중인 앱(electron + apps/desktop).
 * DRCO_APP_EXE 에 설치된(또는 풀어 둔) Dr.Co.exe 경로를 주면 그 실행 파일로 같은 시험을 돌린다(18단계 기준 4).
 */
export const LAUNCH: [string, string[]] = process.env.DRCO_APP_EXE ? [process.env.DRCO_APP_EXE, []] : [join(REPO, "node_modules", "electron", "dist", "electron.exe"), [APP]];
