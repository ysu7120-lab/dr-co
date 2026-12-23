# Dr.Co

사내용 Windows 데스크톱 동업자 도구. 허락한 폴더·DB를 스스로 돌아다니며 일거리를 정리하고 먼저 분석을 내놓는다. 두뇌는 사용자의 Claude Code 구독을 쓴다. 회의를 녹음하면 말하는 대로 글이 올라오고, 끝내면 바로 회의록으로 요약한다.

- 설치 안내: [docs/설치-안내.md](docs/설치-안내.md)
- 계획과 단계별 결과: [docs/PLAN.md](docs/PLAN.md)
- 지금까지의 점검: [docs/점검-15단계까지.md](docs/점검-15단계까지.md), 추후 논의: [docs/추후-논의.md](docs/추후-논의.md)

## 구성
`packages/`(agent-core, workspace, map, upkeep, workmodel, assistant, autonomy, dbconn, writeops, persona, connectors, screen, meeting), `apps/desktop`(Electron), `packs/`(직무 팩), `tests/`(시험 자료).

## 개발 환경 (Windows)
- Node 24 이상, npm. 실제 두뇌 시험에는 `claude`(Claude Code) 로그인이 필요하다.
- 설치: `npm install`
- 시험 자료 만들기: `python -m venv .venv-tests` 후 `tests/fixtures/requirements.txt` 설치, `tests/fixtures/build_workspace.py` 실행(시험용 워크스페이스는 저장소에 없고 이 스크립트가 만든다).
- 타입 검사: `npm run typecheck`
- 패키지 시험: 각 폴더에서 `npx vitest run`. 실제 AI를 부르는 시험은 구독 한도를 쓴다. 받아쓰기 파일(약 583MB)은 저장소에 없다: 처음 한 번 `apps/desktop`에서 `node whisper-files.mjs --download` 로 `tests/.whisper/` 에 받는다. 개발 앱·시험·설치 파일이 모두 이것을 쓴다.
- 앱(개발): `apps/desktop`에서 `npm start`.
- 설치 파일 만들기: `apps/desktop`에서 `npm run package` → `apps/desktop/release/Dr.Co-Setup-<버전>.exe`(서명 없음). 설치와 사용법은 [docs/설치-안내.md](docs/설치-안내.md), 업데이트 폴더는 `node make-feed.mjs`.
- 설치된 앱으로 앱 시험 돌리기: `node package.mjs --dir --selftest` 후 `DRCO_APP_EXE=<release-selftest\win-unpacked\Dr.Co.exe>` 를 주고 `npx vitest run`.

## 주의
- 이 저장소는 public이다(2026-12-24). 설치 파일은 코드 서명 없이 배포하기로 했으므로(18단계) Windows가 "알 수 없는 게시자" 경고를 띄운다.
- 토큰·자격 증명은 저장소에 없다. 외부 도구 토큰은 Windows 자격 증명 관리자에만 저장된다.

## 라이선스
MIT. [LICENSE](LICENSE) 참고. 앱이 내려받는 whisper.cpp와 모델 등 외부 구성 요소는 각자의 라이선스를 따른다.
