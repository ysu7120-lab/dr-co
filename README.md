# Dr.Co

사내용 Windows 데스크톱 동업자 도구. 허락한 폴더·DB를 스스로 돌아다니며 일거리를 정리하고 먼저 분석을 내놓는다. 두뇌는 사용자의 구독형 AI(Claude · GPT · Gemini)를 쓴다.

- 계획과 단계별 결과: [docs/PLAN.md](docs/PLAN.md)
- 지금까지의 점검: [docs/점검-15단계까지.md](docs/점검-15단계까지.md), 추후 논의: [docs/추후-논의.md](docs/추후-논의.md)

## 구성
`packages/`(agent-core, workspace, map, upkeep, workmodel, assistant, autonomy, dbconn, writeops, persona, connectors, screen), `apps/desktop`(Electron), `packs/`(직무 팩), `tests/`(시험 자료).

## 개발 환경 (Windows)
- Node 24 이상, npm. 실제 두뇌 시험에는 각 CLI의 로그인이 필요하다: `claude`(Claude Code), `codex`, `agy`(Antigravity CLI).
- 설치: `npm install`
- 시험 자료 만들기: `python -m venv .venv-tests` 후 `tests/fixtures/requirements.txt` 설치, `tests/fixtures/build_workspace.py` 실행(시험용 워크스페이스는 저장소에 없고 이 스크립트가 만든다).
- 타입 검사: `npm run typecheck`
- 패키지 시험: 각 폴더에서 `npx vitest run`. 실제 AI를 부르는 시험은 구독 한도를 쓴다. GPT는 `DRCO_TEST_BRAIN=gpt`, Gemini는 `DRCO_TEST_BRAIN=gemini`(+ `DRCO_TEST_GEMINI=1`).
- 앱: `apps/desktop`에서 `npm run build` 후 실행.

## 주의
- 이 저장소는 private이다. 설치 파일은 코드 서명 없이 배포하기로 했으므로(18단계) Windows가 "알 수 없는 게시자" 경고를 띄운다.
- 토큰·자격 증명은 저장소에 없다. 외부 도구 토큰은 Windows 자격 증명 관리자에만 저장된다.
