import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserWindow } from "electron";
import type { Services } from "./services.js";

interface Ctx {
  win: BrowserWindow;
  overlay: () => BrowserWindow | null;
  overlayStats: { invokedAt: number; shownAt: number; paintedAt: number; lastCtx: unknown; count: number; history: { invokedAt: number; shownAt: number; paintedAt: number; ctx: any; fg: any }[] };
  invokeOverlay: (src?: { page?: any; folderArg?: string }) => Promise<void>;
  hideOverlay: () => void;
  hotkey: () => { key: string; ok: boolean };
  services: Services;
  opened: string[];
  notified: { title: string; body: string; postId: number }[];
  quit: () => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 화면을 실제로 조작하는 자체 시험. 렌더러의 버튼과 입력창을 DOM 으로 누르고,
 * 결과를 JSON 으로 남긴 뒤 종료한다. 사용: DRCO_SELFTEST=first|second, DRCO_SELFTEST_OUT=<json>
 */
export async function runSelftest(mode: string, c: Ctx): Promise<void> {
  const out = process.env.DRCO_SELFTEST_OUT as string;
  const shots = process.env.DRCO_SELFTEST_SHOTS as string;
  mkdirSync(dirname(out), { recursive: true });
  if (shots) mkdirSync(shots, { recursive: true });
  const result: Record<string, unknown> = { mode, steps: [] as string[], console: [] as string[] };
  c.win.webContents.on("console-message", (e) => { if (e.level === "error" || e.level === "warning") (result.console as string[]).push(`${e.message} (${e.sourceId.split("/").pop()}:${e.lineNumber})`); });
  const step = (s: string) => (result.steps as string[]).push(s);
  const js = <T>(code: string): Promise<T> => c.win.webContents.executeJavaScript(code) as Promise<T>;
  const waitFor = async (code: string, ms = 20_000, what = code): Promise<void> => {
    const t0 = Date.now();
    while (!(await js<boolean>(`!!(${code})`))) {
      if (Date.now() - t0 > ms) throw new Error(`시간 초과: ${what}`);
      await sleep(100);
    }
  };
  const shot = async (name: string) => {
    if (!shots) return;
    await sleep(250);
    const img = await c.win.webContents.capturePage();
    writeFileSync(join(shots, name), img.toPNG());
  };

  try {
    await waitFor("window.__ready === true", 20_000, "화면 준비");
    step("화면 준비");
    const snap = () =>
      js<{ setupVisible: boolean; convs: string[]; msgs: { role: string; text: string; sources: string[] }[]; grants: string[]; banner: string }>(`(() => ({
        setupVisible: !document.getElementById('setup').classList.contains('hidden'),
        convs: [...document.querySelectorAll('#conv-list li .t')].map(e => e.textContent),
        msgs: [...document.querySelectorAll('#messages .msg')].map(m => ({ role: m.classList.contains('user') ? 'user' : m.classList.contains('error') ? 'error' : 'assistant', text: m.querySelector('.body')?.textContent ?? m.textContent, sources: [...m.querySelectorAll('.src')].map(b => b.dataset.label) })),
        grants: [...document.querySelectorAll('#grant-list .n')].map(e => e.textContent),
        banner: document.getElementById('login-banner').classList.contains('hidden') ? '' : document.getElementById('login-banner').textContent,
      }))()`);

    const ask = async (question: string) => {
      await js(`(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(question)}; document.getElementById('composer').requestSubmit(); })()`);
      await waitFor("document.querySelectorAll('#messages .msg.assistant, #messages .msg.error').length > (window.__n ?? 0)", 240_000, "답변");
    };

    if (mode === "briefing") {
      // 기준 1: 저장된 브리핑이 앱을 켠 지 3초 안에 보이고, 이때 AI 를 부르지 않는다
      const ledgerCount = () => (c.services.map.prepare("SELECT count(*) n FROM ledger").get() as { n: number }).n;
      const feedCount = () => (c.services.map.prepare("SELECT count(*) n FROM feed_posts").get() as { n: number }).n;
      const l0 = ledgerCount();
      await waitFor("window.__briefingShownAt !== undefined", 10_000, "브리핑 표시");
      result.processUptimeMsAtVisible = Math.round(process.uptime() * 1000);
      result.briefingShownAtMs = await js<number>("window.__briefingShownAt");
      result.shown = await js(`(() => ({ view: !document.getElementById('briefing').classList.contains('hidden'), sections: [...document.querySelectorAll('#b-sections .bsec h3')].map(h => h.textContent), entries: document.querySelectorAll('#b-sections .entry').length, chips: document.querySelectorAll('#b-sections .src').length, meta: document.getElementById('b-meta').textContent }))()`);
      await shot("05-briefing.png");
      // 시작 직후의 색인·자율 루프가 도는 동안을 지켜본다
      await sleep(6000);
      result.ledgerDelta = ledgerCount() - l0;
      result.feedPostsAfter = feedCount();
      result.budgetLine = await js<string>("document.getElementById('budget').textContent");
      const label = await js<string | null>("document.querySelector('#b-sections .src')?.dataset.label ?? null");
      if (label) { await js("document.querySelector('#b-sections .src').click()"); await sleep(400); }
      result.opened = [...c.opened];
      result.notified = [...c.notified];
    } else if (mode === "overlay") {
      // 실제 전역 단축키·실제 탐색기 창·실제 네이티브 호스트로 부른 오버레이를 단계별로 시험한다. 단계는 시험 쪽이 `phase.json` 으로 지시한다.
      const dir2 = process.env.DRCO_SELFTEST_DIR as string;
      c.services.grants.add(process.env.DRCO_SELFTEST_GRANT as string);
      await c.services.rescan();
      const { readFileSync: rd, existsSync: ex, writeFileSync: wr } = await import("node:fs");
      const ov = () => c.overlay() as import("electron").BrowserWindow;
      const ovjs = <T>(code: string) => ov().webContents.executeJavaScript(code) as Promise<T>;
      const ask = async (q: string) => {
        const n0 = c.services.audit.entries().length;
        await ovjs(`(() => { const i = document.getElementById('q'); i.value = ${JSON.stringify(q)}; document.getElementById('form').requestSubmit(); })()`);
        const t0 = Date.now();
        while (!(await ovjs<boolean>("!document.getElementById('answer').classList.contains('hidden')"))) {
          if (Date.now() - t0 > 240_000) throw new Error("오버레이 답변 시간 초과");
          await sleep(200);
        }
        const answer = await ovjs<string>("document.getElementById('answer').textContent");
        const calls = c.services.audit.entries().slice(n0).map((e) => ({ tool: e.tool, args: e.args, decision: e.decision }));
        return { answer, calls };
      };
      wr(join(dir2, "ready.json"), JSON.stringify({ hotkey: c.hotkey(), pid: process.pid }));
      const phases: Record<string, unknown> = {};
      let lastPhase = "";
      for (;;) {
        await sleep(150);
        if (!ex(join(dir2, "phase.json"))) continue;
        const ph = JSON.parse(rd(join(dir2, "phase.json"), "utf8")) as { name: string; seq: number; n?: number; question?: string; folderArg?: string };
        if (`${ph.name}${ph.seq}` === lastPhase) continue;
        lastPhase = `${ph.name}${ph.seq}`;
        if (ph.name === "end") break;
        const base = c.overlayStats.history.length;
        const waitNew = async (n: number, ms = 60_000) => {
          const t0 = Date.now();
          while (c.overlayStats.history.length < base + n || c.overlayStats.history.slice(base).some((h) => !h.paintedAt)) {
            if (Date.now() - t0 > ms) throw new Error(`오버레이 호출 ${n}번을 기다리다 시간 초과(받은 것 ${c.overlayStats.history.length - base})`);
            await sleep(50);
          }
        };
        let res: unknown;
        try {
          if (ph.name === "keys") {
            // 누를 때마다 오버레이가 닫힌 상태에서 시작하도록, 그려진 것을 확인하면 닫는다
            const tk = Date.now();
            for (let seen = 0; seen < (ph.n ?? 1); ) {
              if (Date.now() - tk > 60_000) throw new Error("단축키 호출을 기다리다 시간 초과");
              if (c.overlayStats.history.length - base > seen && c.overlayStats.history[base + seen]!.paintedAt) { await sleep(250); c.hideOverlay(); await sleep(250); seen++; }
              await sleep(30);
            }
            await waitNew(ph.n ?? 1);
            res = { history: c.overlayStats.history.slice(base).map((h) => ({ invokedAt: h.invokedAt, shownAt: h.shownAt, paintedAt: h.paintedAt, source: h.ctx?.source, exe: h.ctx?.app?.exe, fg: h.fg })) };
          } else if (ph.name === "invoke") {
            if (ph.folderArg) void c.invokeOverlay({ folderArg: ph.folderArg }); // 탐색기 우클릭 메뉴가 앱을 `--ask <폴더>` 로 부르면 이 경로로 온다
            await waitNew(1);
            const h = c.overlayStats.history.at(-1)!;
            const chips = await ovjs<string[]>("[...document.querySelectorAll('#chips .chip')].map(x => x.textContent)");
            const out = ph.question ? await ask(ph.question) : { answer: "", calls: [] };
            res = { fg: h.fg, pendingWrites: c.services.writes.queue.list("pending", 50).length, pendingExt: c.services.ext.queue.list("pending", 50).length, ctx: { source: h.ctx?.source, app: h.ctx?.app, folder: h.ctx?.folder, page: h.ctx?.page ? { url: h.ctx.page.url, title: h.ctx.page.title, selection: h.ctx.page.selection } : null, ext: h.ctx?.ext?.label ?? null, hints: h.ctx?.hints }, chips, count: c.overlayStats.history.length - base, ...out };
          } else if (ph.name === "idle") {
            await sleep(ph.n ?? 3000);
            res = { count: c.overlayStats.history.length - base, accepted: c.services.bridge.stats.accepted, rejected: c.services.bridge.stats.rejected };
          } else res = { error: "알 수 없는 단계" };
        } catch (e) {
          res = { error: e instanceof Error ? e.message : String(e) };
        }
        phases[`${ph.name}${ph.seq}`] = res;
        wr(join(dir2, `done-${ph.name}${ph.seq}.json`), JSON.stringify(res));
      }
      result.phases = phases;
    } else if (mode === "connect") {
      // 설정 화면에서 외부 도구를 연결하면 브리핑에 외부 구역이 나오고, 승인함 카드를 눌러야 댓글이 나간다(가짜 외부 서버)
      const E = JSON.parse(process.env.DRCO_SELFTEST_SERVERS as string) as Record<string, string>;
      await js("document.getElementById('open-setup').click()");
      await waitFor("document.getElementById('conn-kind')", 10_000, "외부 도구 화면");
      const fill = (id: string, v: string) => js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(v)}; })()`);
      let expected = 0;
      const connect = async (kind: string, f: Record<string, string>) => {
        await js(`(() => { const k = document.getElementById('conn-kind'); k.value = ${JSON.stringify(kind)}; k.dispatchEvent(new Event('change')); })()`);
        for (const [id, v] of Object.entries(f)) await fill(id, v);
        expected++;
        await js("document.getElementById('conn-msg').textContent = ''");
        await js("document.getElementById('conn-add').click()");
        await waitFor(`(document.querySelectorAll('#conn-list li .conn-del').length === ${expected} && document.getElementById('conn-msg').textContent === '연결했습니다') || /하지 못|필요|거부|오류|서버/.test(document.getElementById('conn-msg').textContent)`, 30_000, `${kind} 연결`);
        await sleep(300);
        return js<string>("document.getElementById('conn-msg').textContent");
      };
      result.msgs = [
        await connect("jira", { "conn-base": E.jira as string, "conn-flavor": "cloud", "conn-email": "seoyeon@example.com", "conn-token": "JIRA-E2E-TOKEN-1111" }),
        await connect("github", { "conn-base": E.github as string, "conn-token": "GH-E2E-TOKEN-2222" }),
        await connect("gitlab", { "conn-base": E.gitlab as string, "conn-token": "GL-E2E-TOKEN-3333" }),
        await connect("figma", { "conn-base": E.figma as string, "conn-files": "F1", "conn-token": "FIG-E2E-TOKEN-4444" }),
      ];
      // Google Chat 은 브라우저 로그인(OAuth)이라 화면 시험에서는 허브로 직접 연결한다
      const gc = await c.services.connectors.connect({ kind: "gchat", config: { baseUrl: E.gchat, displayName: "서연" }, token: "ya29.E2E" });
      result.gchat = gc.ok;
      await c.services.connectors.syncAll();
      c.services.rebuildBriefing();
      await waitFor("document.querySelectorAll('#conn-list li').length === 5", 10_000, "연결 5개");
      result.connList = await js<string[]>("[...document.querySelectorAll('#conn-list li')].map(l => l.textContent)");
      await shot("18-connectors.png");
      await js("document.getElementById('close-setup').click()");
      await js("document.getElementById('open-briefing').click()");
      await waitFor("[...document.querySelectorAll('#b-sections .bsec h3')].some(h => h.textContent.startsWith('외부 도구에서'))", 20_000, "외부 구역");
      result.extEntries = await js<string[]>("[...document.querySelectorAll('#b-sections .bsec')].find(s => s.querySelector('h3').textContent.startsWith('외부 도구에서')).querySelectorAll('.entry') ? [...[...document.querySelectorAll('#b-sections .bsec')].find(s => s.querySelector('h3').textContent.startsWith('외부 도구에서')).querySelectorAll('.entry')].map(e => e.textContent) : []");
      await shot("19-briefing-external.png");
      result.linkLabels = await js<string[]>("[...document.querySelectorAll('#b-sections .src.link')].map(b => b.textContent)");
      await js("document.querySelector('#b-sections .src.link').click()");
      await sleep(400);
      result.opened = [...c.opened];
      // 외부 쓰기 제안 → 승인함 카드 → 승인
      const it = c.services.connectors.store.items({ limit: 100 }).find((i) => i.key === "ORD-12");
      const jira = c.services.connectors.store.list().find((x) => x.kind === "jira");
      if (!it || !jira) throw new Error("Jira 항목이 없다");
      const p = c.services.ext.queue.propose({ connId: jira.id, kind: "comment", target: it.extId, text: "환불 정책이 확정되면 알려 주세요." }, { origin: "chat" });
      result.proposed = p.ok;
      c.services.emit();
      await waitFor("!document.getElementById('pending').classList.contains('hidden')", 10_000, "승인함 배지");
      await js("document.getElementById('open-inbox').click()");
      await waitFor("document.querySelectorAll('#inbox-cards .extcard').length === 1", 10_000, "외부 쓰기 카드");
      result.card = await js<string>("document.querySelector('#inbox-cards .extcard').textContent");
      await shot("20-ext-card.png");
      result.postsBefore = (await fetch(`${E.jira}/__posts`).then((r) => r.json())) as unknown;
      await js("document.querySelector('#inbox-cards .extcard .ext-approve').click()");
      await waitFor("document.querySelectorAll('#inbox-cards .extcard').length === 0", 10_000, "카드 처리");
      result.postsAfter = (await fetch(`${E.jira}/__posts`).then((r) => r.json())) as unknown;
    } else if (mode === "onboard") {
      // 처음 실행 → 폴더 → Claude 확인 → 직무 추천 → 적용·배치 → 첫 브리핑까지, 실제 창과 실제 Claude 로
      const T0 = Date.now();
      const marks: Record<string, number> = {};
      const mark = (k: string) => (marks[k] = Date.now() - T0);
      const text = (sel: string) => js<string>(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ''`);
      result.firstScreen = await js<number>("window.__obStep");
      await shot("11-onboard-1.png");
      await js("document.getElementById('ob-add-folder').click()");
      await waitFor("document.querySelectorAll('#ob-grants li').length === 1", 20_000, "폴더 허락");
      const t1 = Date.now();
      while (c.services.index.running || !c.services.index.lastFinishedAt) {
        if (Date.now() - t1 > 120_000) throw new Error("색인이 끝나지 않았다");
        await sleep(200);
      }
      await waitFor("!document.getElementById('ob-next-1').disabled", 10_000, "다음 단추");
      mark("folder");
      await js("document.getElementById('ob-next-1').click()");
      await waitFor("window.__obStep === 2 && document.getElementById('ob-login-title').textContent !== ''", 20_000, "Claude 확인");
      result.login = { state: await js<string>("window.__obLogin"), title: await text("#ob-login-title"), steps: await js<string[]>("[...document.querySelectorAll('#ob-login-steps li')].map(l => l.textContent)"), nextDisabled: await js<boolean>("document.getElementById('ob-next-2').disabled") };
      await shot("12-onboard-2.png");
      if (process.env.DRCO_SELFTEST_LOGIN) { result.stoppedAtLogin = true; }
      else {
        mark("login");
        await js("document.getElementById('ob-next-2').click()");
        await waitFor("window.__obStep === 3 && document.querySelectorAll('#ob-packs .packcard').length >= 3", 20_000, "직무 추천");
        result.packs = await js<{ name: string; checked: boolean; why: string }[]>("[...document.querySelectorAll('#ob-packs .packcard')].map(d => ({ name: d.querySelector('label span').textContent, checked: d.querySelector('input').checked, why: d.querySelector('.why').textContent }))");
        await shot("13-onboard-3.png");
        mark("recommend");
        await js("document.getElementById('ob-next-3').click()");
        await waitFor("window.__obStep === 4", 20_000, "에이전트 배치");
        result.placements = await js<string[]>("[...document.querySelectorAll('#ob-placements li')].map(l => l.textContent)");
        await shot("14-onboard-4.png");
        mark("placed");
        await js("document.getElementById('ob-next-4').click()");
        await waitFor("!document.getElementById('ob-finish').classList.contains('hidden')", 480_000, "첫 브리핑");
        mark("firstBriefing");
        result.summary = await text("#ob-summary");
        result.first = await js("window.__obFirst");
        await shot("15-onboard-5.png");
        await js("document.getElementById('ob-finish').click()");
        await waitFor("!document.getElementById('briefing').classList.contains('hidden') && document.querySelector('#b-sections .bsec')", 20_000, "브리핑 화면");
        mark("shown");
        const secs = () => js<string[]>("[...document.querySelectorAll('#b-sections .bsec h3')].map(h => h.textContent)");
        result.sectionsIT = await secs();
        await shot("16-onboard-briefing.png");
        // 팩을 바꾸면(재무만) 관점 구역이 바뀐다
        await js("document.getElementById('open-setup').click()");
        await waitFor("document.querySelectorAll('#persona-packs .packcard').length >= 3", 10_000, "팩 목록");
        await js("[...document.querySelectorAll('#persona-packs .packcard')].forEach(d => { d.querySelector('input').checked = d.querySelector('label span').textContent.startsWith('재무'); })");
        await js("document.getElementById('persona-apply').click()");
        await waitFor("document.getElementById('persona-msg').textContent !== ''", 10_000, "팩 적용");
        result.placementsFinance = await js<string[]>("[...document.querySelectorAll('#persona-placements li')].map(l => l.textContent)");
        await js("document.getElementById('close-setup').click()");
        await js("document.getElementById('open-briefing').click()");
        await sleep(800);
        result.sectionsFinance = await secs();
        await shot("17-briefing-finance.png");
        result.totalMs = Date.now() - T0;
      }
      result.marks = marks;
    } else if (mode === "write") {
      // 대화로 파일 변경을 부탁하면 승인함에 카드가 쌓이고, 카드를 누르기 전에는 아무것도 바뀌지 않는다. 승인하면 실행되고 되돌릴 수 있다.
      const ws = process.env.DRCO_SELFTEST_GRANT as string;
      c.services.grants.add(ws, "readwrite");
      await c.services.rescan();
      await js("document.getElementById('new-conv').click()");
      await sleep(500);
      const fileA = join(ws, "업무문서", "12월_확인메모.md");
      const fileB = join(ws, "업무문서", "체크리스트", "사본_삭제대상.md");
      writeFileSync(fileB, "# 삭제 대상 메모\n이 파일은 시험용 복사본입니다. 삭제해도 됩니다.\n");
      await c.services.rescan();
      const snapTree = () => ({ a: existsSync(fileA), b: existsSync(fileB) });
      result.before = snapTree();
      await js("window.__n = 0");
      await ask("업무문서 폴더에 '12월_확인메모.md' 파일을 새로 만들어 줘. 내용은 첫 줄 '# 확인', 둘째 줄 '- 시험 메모' 로 해 줘.");
      result.afterAskCreate = { files: snapTree(), pending: c.services.writes.queue.list("pending").length, reply: await js<string>("[...document.querySelectorAll('#messages .msg.assistant .body')].at(-1)?.textContent ?? ''") };
      await js("window.__n = document.querySelectorAll('#messages .msg.assistant, #messages .msg.error').length");
      await ask("업무문서/체크리스트 폴더의 '사본_삭제대상.md' 파일을 삭제해 줘.");
      result.afterAskDelete = { files: snapTree(), pending: c.services.writes.queue.list("pending").length };
      await waitFor("!document.getElementById('pending').classList.contains('hidden')", 10_000, "승인함 배지");
      result.badge = await js<string>("document.getElementById('pending').textContent");
      await js("document.getElementById('open-inbox').click()");
      await waitFor("document.querySelectorAll('#inbox-cards .wcard').length >= 2", 10_000, "카드 표시");
      result.cards = await js<string[]>("[...document.querySelectorAll('#inbox-cards .wcard')].map(c => c.querySelector('.wt').textContent + ' | ' + c.querySelector('pre').textContent.slice(0, 200))");
      await shot("09-inbox.png");
      result.noActionYet = snapTree();
      // 삭제 카드부터 승인
      await js("[...document.querySelectorAll('#inbox-cards .wcard')].find(c => c.querySelector('.wt').textContent.startsWith('삭제')).querySelector('.approve').click()");
      await waitFor("document.querySelectorAll('#journal-list li .undo').length >= 1", 10_000, "실행 기록");
      result.afterApproveDelete = snapTree();
      await js("[...document.querySelectorAll('#inbox-cards .wcard')].find(c => c.querySelector('.wt').textContent.startsWith('새 파일')).querySelector('.approve').click()");
      await waitFor("document.querySelectorAll('#journal-list li .undo').length >= 2", 10_000, "두 번째 실행 기록");
      result.afterApproveAll = { ...snapTree(), content: existsSync(fileA) ? readFileSync(fileA, "utf8") : null };
      await shot("10-inbox-done.png");
      // 되돌리기: 모두
      while ((await js<number>("document.querySelectorAll('#journal-list li .undo').length")) > 0) {
        const n = await js<number>("document.querySelectorAll('#journal-list li .undo').length");
        await js("document.querySelector('#journal-list li .undo').click()");
        await waitFor(`document.querySelectorAll('#journal-list li .undo').length < ${n}`, 10_000, "되돌리기 반영");
      }
      result.afterUndo = snapTree();
      result.fileBBack = readFileSync(fileB, "utf8");
    } else if (mode === "db") {
      // 폴더를 허락하고, 설정 화면에서 DB 를 연결하면, 묻지 않아도 문서와 어긋난 수치가 피드에 올라온다
      c.services.grants.add(process.env.DRCO_SELFTEST_GRANT as string);
      await c.services.rescan();
      await js("document.getElementById('open-setup').click()");
      await waitFor("document.querySelectorAll('#db-candidates li button').length >= 1", 20_000, "DB 후보 표시");
      result.candidates = await js<string[]>("[...document.querySelectorAll('#db-candidates li')].map(li => li.textContent)");
      await shot("06-db-candidates.png");
      await js("[...document.querySelectorAll('#db-candidates li')].find(li => li.textContent.includes('orderhub.db')).querySelector('button').click()");
      await waitFor("document.querySelectorAll('#db-list li').length === 1", 20_000, "연결한 DB 표시");
      result.connected = await js<string[]>("[...document.querySelectorAll('#db-list li')].map(li => li.textContent)");
      step("DB 연결");
      const t0 = Date.now();
      while (c.services.dbAnalyzer.list().length < 4) {
        if (Date.now() - t0 > 240_000) throw new Error("문서-DB 분석 결과가 나오지 않았다");
        await sleep(500);
      }
      result.analysisMs = Date.now() - t0;
      result.findings = c.services.dbAnalyzer.list().map((f) => ({ what: f.what, rel: f.docRel, doc: f.docValue, db: f.dbValue }));
      await waitFor("document.querySelector('#db-list li')?.textContent.includes('어긋난 수치')", 20_000, "어긋난 수치 표시");
      result.connectedAfter = await js<string[]>("[...document.querySelectorAll('#db-list li')].map(li => li.textContent)");
      await shot("07-db-connected.png");
      await js("document.getElementById('close-setup').click()");
      await js("document.getElementById('open-briefing').click()");
      await waitFor("[...document.querySelectorAll('#feed-list li')].some(li => li.textContent.includes('어긋나는 수치'))", 20_000, "피드의 불일치 글");
      result.feed = await js<string[]>("[...document.querySelectorAll('#feed-list li')].map(li => li.textContent.slice(0, 400))");
      await shot("08-db-feed.png");
      result.unseen = await js<string>("document.getElementById('unseen').textContent");
      // 연결을 끊으면 목록에서 사라진다
      await js("document.getElementById('open-setup').click()");
      await waitFor("document.querySelectorAll('#db-list li button').length >= 1", 10_000, "연결 해제 버튼");
      await js("document.querySelector('#db-list li button').click()");
      await waitFor("document.querySelectorAll('#db-list li').length === 0", 10_000, "연결 해제 반영");
      step("연결 해제");
    } else if (mode === "first") {
      result.initial = await snap();
      await shot("01-setup.png");
      await js("document.getElementById('add-folder').click()");
      await waitFor("document.querySelectorAll('#grant-list .n').length === 1", 20_000, "폴더 허락 반영");
      step("폴더 허락");
      const t0 = Date.now();
      while (c.services.index.running || !c.services.index.lastFinishedAt) {
        if (Date.now() - t0 > 120_000) throw new Error("색인이 끝나지 않았다");
        await sleep(200);
      }
      result.indexFiles = c.services.index.files;
      step("색인 완료");
      await js("document.getElementById('close-setup').click()");
      await waitFor("document.getElementById('setup').classList.contains('hidden')", 5000, "채팅 화면");
      await ask(process.env.DRCO_SELFTEST_QUESTION ?? "환불 API 출시일은 언제지?");
      step("답변 받음");
      result.afterAsk = await snap();
      await shot("02-chat.png");
      const label = await js<string | null>("document.querySelector('#messages .src')?.dataset.label ?? null");
      result.firstSource = label;
      if (label) {
        await js("document.querySelector('#messages .src').click()");
        await sleep(500);
      }
      result.opened = [...c.opened];
      result.openedExists = c.opened.map((p) => existsSync(p));
      // 허락 밖 경로는 열리지 않는다
      result.outsideOpen = await js(`window.drco.openSource('C:\\\\Windows\\\\win.ini')`);
      result.counts = {
        files: (c.services.map.prepare("SELECT count(*) n FROM files").get() as { n: number }).n,
        conversations: c.services.store.listConversations().length,
      };
    } else if (mode === "second") {
      result.restored = await snap();
      await shot("03-restored.png");
      result.openedSetup = await js<boolean>("!document.getElementById('setup').classList.contains('hidden')");
      result.counts = {
        files: (c.services.map.prepare("SELECT count(*) n FROM files").get() as { n: number }).n,
        conversations: c.services.store.listConversations().length,
        grants: c.services.grants.list().length,
      };
      const label = await js<string | null>("document.querySelector('#messages .src')?.dataset.label ?? null");
      if (label) {
        await js("document.querySelector('#messages .src').click()");
        await sleep(500);
      }
      result.opened = [...c.opened];
      await js("window.__n = document.querySelectorAll('#messages .msg.assistant, #messages .msg.error').length");
      await ask("방금 내가 무엇을 물어봤는지 한 문장으로 다시 말해 줘. 파일은 찾지 않아도 돼.");
      result.afterFollowup = await snap();
      await shot("04-followup.png");
    }
    result.ok = true;
  } catch (e) {
    result.ok = false;
    result.error = e instanceof Error ? e.message : String(e);
    try { result.snapshot = await c.win.webContents.executeJavaScript("document.body.innerText.slice(0, 600)"); } catch { /* 무시 */ }
    try { result.connMsg = await c.win.webContents.executeJavaScript("document.getElementById('conn-msg')?.textContent"); } catch { /* 무시 */ }
  }
  writeFileSync(out, JSON.stringify(result, null, 1));
  c.quit();
}
