import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, screen, powerSaveBlocker, session, shell, Tray, type IpcMainInvokeEvent } from "electron";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Updater, ioFor } from "./updater.js";
import { latestBriefing, listFeed, markSeen, unseenCount } from "@drco/autonomy";
import { GrantError } from "@drco/workspace";
import type { Foreground } from "@drco/screen";
import { SELF_EXES, askArgFromArgv, explorerMenuCommand, nativeHostRegistered, registerExplorerMenu, registerNativeHost, unregisterExplorerMenu, type PageContext, type ScreenContext } from "@drco/screen";
import { Services } from "./services.js";
import { MEETING_KINDS, cleanSegments, names, type Meeting, type TrackName } from "@drco/meeting";
import type { OverlayView, ScreenStatus } from "./ipc.js";
import type { MeetingLine, MeetingListItem, MeetingView } from "./ipc.js";
import type { AppState, AskEvent, BrainView, BriefingView, ConnectorView, ConnectInput, DbCandidateView, DelegationView, ExtCardView, FeedView, FirstBriefingView, GuidanceView, JournalView, PackRecView, PersonaStatus, PlacementView, WriteCardView } from "./ipc.js";

/**
 * 개발·시험용 환경 변수(DRCO_SELFTEST*, DRCO_USER_DATA, DRCO_PACKS_DIR, DRCO_VAULT*, DRCO_MODEL/EFFORT)는 설치된 앱에서는 무시한다.
 * 자체 시험 모드는 폴더를 묻지 않고 허락하고 승인 단추를 스스로 누르므로, 설치본에서 환경 변수만으로 켜지면 안 된다.
 */
/** 시험용 설치본(package.mjs --selftest)만 package.json 에 표시가 있어 시험 환경 변수를 받는다. 배포용 설치본에는 표시가 없다. */
const SELFTEST_BUILD = (() => { try { return app.isPackaged && (JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8")) as { drcoSelftest?: boolean }).drcoSelftest === true; } catch { return false; } })();
const DEV = !app.isPackaged || SELFTEST_BUILD;
const env = (k: string): string | undefined => (DEV ? process.env[k] : undefined);
if (env("DRCO_USER_DATA")) app.setPath("userData", env("DRCO_USER_DATA") as string);
const SELFTEST = env("DRCO_SELFTEST") ?? "";

if (SELFTEST === "meeting" || SELFTEST === "longmeeting") {
  // 자체 시험은 실제 마이크를 켜지 않는다: 준비한 음성 파일을 마이크로 쓴다
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-file-for-fake-audio-capture", `${env("DRCO_SELFTEST_VOICE")}%noloop`);
}

// 다른 창을 보는 동안에도 회의 녹음이 느려지지 않게 한다
for (const s of ["disable-renderer-backgrounding", "disable-background-timer-throttling", "disable-backgrounding-occluded-windows"]) app.commandLine.appendSwitch(s);

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let services: Services;
let quitting = false;
const running = new Map<string, AbortController>();
const liveNotes = new Set<Notification>();

/** 설치 위치가 아니라 이 파일(dist/main.cjs) 기준으로 화면 파일을 찾는다 */
const rendererFile = join(__dirname, "..", "renderer", "index.html");
const iconFile = join(__dirname, "..", "assets", "tray.png");

/** 화면에서 온 요청만 받는다 */
function trusted(e: IpcMainInvokeEvent): boolean {
  const url = e.senderFrame?.url ?? "";
  return e.sender === win?.webContents && url.startsWith("file://") && url.endsWith("renderer/index.html");
}
const guard = <A extends unknown[], R>(fn: (...a: A) => Promise<R> | R) => (e: IpcMainInvokeEvent, ...a: A): Promise<R> | R => {
  if (!trusted(e)) throw new Error("허용되지 않은 호출");
  return fn(...a);
};

/** 업데이트: 위치(주소 또는 폴더)는 설정에 저장한다. 받아 둔 설치 파일은 종료할 때 조용히 설치한다. */
let pendingInstaller: string | null = null;
function updaterOrNull(): Updater | null {
  const src = services.store.getSetting("updateFeed");
  if (!src) return null;
  return new Updater({ dir: join(app.getPath("userData"), "updates"), current: app.getVersion(), io: ioFor(src) });
}
function pendingVersion(file: string): string {
  return /Setup-(\d+\.\d+\.\d+)\.exe$/.exec(file)?.[1] ?? "0.0.0";
}
function runInstaller(file: string): void {
  // 조용한 설치(/S) 뒤 새 버전을 다시 실행한다. 설치 프로그램은 이 앱과 따로 돈다.
  spawn(file, SELFTEST ? ["/S"] : ["/S", "--force-run"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}
async function checkUpdate(): Promise<{ ok: boolean; message: string; version: string | null; rollbackTo: string | null }> {
  const u = updaterOrNull();
  if (!u) return { ok: false, message: "업데이트 위치가 설정되지 않았습니다.", version: null, rollbackTo: null };
  try {
    const st = await u.check();
    if (!st.available) return { ok: true, message: `최신 버전입니다(${st.current}).`, version: null, rollbackTo: st.rollbackTo };
    const f = await u.download(st.available);
    pendingInstaller = f;
    return { ok: true, message: `새 버전 ${st.available.version} 을 받았습니다. 앱을 끌 때 설치합니다.${st.available.notes ? " " + st.available.notes : ""}`, version: st.available.version, rollbackTo: st.rollbackTo };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e), version: null, rollbackTo: null };
  }
}

async function doRollback(): Promise<{ ok: boolean; message: string }> {
  const u = updaterOrNull();
  if (!u) return { ok: false, message: "업데이트 위치가 설정되지 않았습니다." };
  try {
    if (!app.isPackaged) return { ok: false, message: "설치된 앱에서만 되돌립니다." };
    const r = await u.rollback();
    pendingInstaller = r.file;
    return { ok: true, message: `${r.version} 으로 되돌립니다. 앱을 종료하고 설치합니다.` };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

function loginText(state: string): string {
  return state === "login_required" ? "Claude 로그인이 필요합니다. 터미널에서 claude 를 실행해 로그인하세요." : state === "not_installed" ? "Claude Code 가 설치되어 있지 않습니다." : "Claude 상태를 확인하지 못했습니다.";
}
function brainView(): BrainView {
  const l = services.limitsNow();
  return { limits: l ? { windows: l.windows.map((w) => ({ label: w.label, used: w.usedFraction, resetsAt: w.resetsAt })), reached: l.reached, plan: l.plan } : null };
}

async function appState(): Promise<AppState> {
  const login = await services.login();
  return {
    grants: services.grants.list().map((g) => ({ id: g.id, name: g.name, path: g.path, access: g.access })),
    excludes: services.grants.extraExcludes(),
    index: { ...services.index },
    login:
      login.state === "ready"
        ? { state: "ready", text: `${login.method} 로그인됨` }
        : { state: login.state, text: loginText(login.state) },
    conversations: services.store.listConversations(),
    unseen: unseenCount(services.map),
    autonomy: (({ spentTokens, budgetTokens, paused, pausedBy, limitUsed, limitShare }) => ({ spentTokens, budgetTokens, paused, pausedBy, limitUsed, limitShare }))(services.autonomy.status()),
    brain: brainView(),
    me: services.store.getSetting("me"),
    onboarded: services.isOnboarded(),
    pendingWrites: services.writes.queue.list("pending", 500).length + services.ext.queue.list("pending", 500).length,
    dbs: services.dbs.list().map((c) => {
      const r = services.dbs.resolve(c);
      return {
        id: c.id, name: c.name, shown: r.ok ? r.shown : `${rootName(c.rootId)}/${c.rel}`, usable: r.ok, reason: r.ok ? null : r.reason,
        openFindings: services.dbAnalyzer.list(c.id, "open").length, analyzedAt: services.dbs.getState(c.id)?.analyzedAt ?? null,
      };
    }),
  };
}

const rootName = (id: string): string => services.grants.list().find((g) => g.id === id)?.name ?? "?";
const labelOf = (rootId: string, rel: string): string => `${rootName(rootId)}/${rel}`;
type Src = { rootId: string; rel: string; loc: string | null };

/** 저장된 브리핑을 읽기만 한다(만들지 않는다) */
function briefingView(): BriefingView | null {
  const b = latestBriefing(services.map);
  if (!b) return null;
  return {
    postId: b.id, preparedAt: b.briefing.preparedAt, forDate: b.briefing.forDate,
    sections: b.briefing.sections.map((s) => ({
      id: s.id, title: s.title,
      entries: s.entries.map((e) => ({ itemId: e.itemId, text: e.text, reason: e.reason, due: e.due, owner: e.owner, status: e.status, flags: e.flags, sources: e.sources.map((x) => ({ label: labelOf(x.rootId, x.rel), rel: x.rel, loc: x.loc })), links: e.links ?? [] })),
    })),
  };
}

function feedView(): FeedView[] {
  return listFeed(services.map, { limit: 30 }).map((p) => {
    const body = p.body as { entries?: { text: string; reason: string; sources?: Src[]; links?: { label: string; url: string }[] }[] };
    return {
      id: p.id, kind: p.kind, title: p.title, createdAt: p.createdAt, urgent: p.urgent, seen: p.seen,
      entries: (body.entries ?? []).slice(0, 12).map((e) => ({ text: e.text, reason: e.reason, sources: (e.sources ?? []).map((x) => ({ label: labelOf(x.rootId, x.rel), loc: x.loc })), links: e.links ?? [] })),
    };
  });
}

// ── 회의 녹음 ──
/** 사용자가 "녹음 시작"을 누른 직후에만 마이크·컴퓨터 소리를 연다 */
let captureUntil = 0;
const lineOf = (s: Meeting["segments"][number]): MeetingLine => ({ t0: s.t0, t1: s.t1, me: s.track === "mic", text: s.text });
function meetingView(m: Meeting): MeetingView {
  const done = m.state === "done";
  return {
    id: m.id, convId: m.convId, state: m.state, title: m.title, startedAt: m.startedAt, durationMs: m.durationMs, progress: services.meetings.progress(m),
    two: !!m.tracks.sys && m.segments.some((s) => s.track === "sys"),
    lines: done ? [] : cleanSegments(m.segments).map(lineOf),
    partial: m.state === "recording" ? services.meetings.interim(m).map((s) => ({ t0: s.t0, t1: s.t0, me: s.track === "mic", text: s.text })) : [],
    count: m.segments.length, minutes: m.minutes, error: m.error, erased: m.erased, notes: m.notes ?? "", fileNote: m.fileNote ?? null, hasFile: !!m.file,
    people: m.people ?? "", kind: m.kind ?? "general", ask: m.ask ?? "", rev: m.rev ?? 0,
    editable: services.meetings.editable(m), canUndo: services.meetings.canUndo(m), hasAudio: m.audio && !m.erased && m.state !== "recording",
  };
}
function registerMeeting(): void {
  const mt = services.meetings;
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => {
    const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
    cb(wc === win?.webContents && Date.now() < captureUntil && (perm === "display-capture" || (perm === "media" && !types.includes("video"))));
  });
  session.defaultSession.setDisplayMediaRequestHandler((req, cb) => {
    // 화면은 쓰지 않는다. Windows 가 소리만 따로 주지 않아 함께 요청하고, 화면 쪽은 받자마자 끈다.
    if (Date.now() >= captureUntil || req.frame !== win?.webContents.mainFrame) { cb({}); return; }
    void desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }).then((s) => (s[0] ? cb({ video: s[0], audio: SELFTEST && !env("DRCO_SELFTEST_SECONDS") ? "loopbackWithMute" : "loopback" }) : cb({})), () => cb({}));
  });
  let awake: number | null = null;
  services.onMeeting = (m) => {
    // 녹음하는 동안 PC 가 절전으로 들어가지 않게 한다(화면이 꺼지는 것은 막지 않는다)
    const on = mt.active() !== null;
    if (on && awake === null) awake = powerSaveBlocker.start("prevent-app-suspension");
    else if (!on && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
    win?.webContents.send("meeting:changed", meetingView(m));
  };
  services.onMeetingDone = (m) => {
    if (SELFTEST || win?.isFocused() || !Notification.isSupported()) return;
    const note = new Notification({ title: "회의록을 다 썼습니다", body: m.title });
    note.on("click", () => { showWindow(); win?.webContents.send("open:meeting", m.id); liveNotes.delete(note); });
    note.on("close", () => liveNotes.delete(note));
    liveNotes.add(note);
    note.show();
  };
  ipcMain.handle("meeting:prepare", guard(() => services.prepareMeeting()));
  ipcMain.handle("meeting:arm", guard(() => { captureUntil = Date.now() + 20_000; services.prepareMeeting(); }));
  ipcMain.handle("meeting:start", guard((c: string) => { captureUntil = 0; return meetingView(services.startMeeting(String(c))); }));
  ipcMain.handle("meeting:pcm", guard((id: string, t: string, b: ArrayBuffer) => {
    if ((t !== "mic" && t !== "sys") || !(b instanceof ArrayBuffer) || b.byteLength > 1_000_000) throw new Error("잘못된 소리 조각");
    mt.append(String(id), t as TrackName, Buffer.from(b));
  }));
  ipcMain.handle("meeting:stop", guard((id: string) => mt.stop(String(id))));
  ipcMain.handle("meeting:retry", guard((id: string) => mt.retry(String(id))));
  ipcMain.handle("meeting:erase", guard((id: string) => mt.erase(String(id))));
  ipcMain.handle("meeting:get", guard((id: string) => { const m = mt.get(String(id)); return m ? meetingView(m) : null; }));
  ipcMain.handle("meeting:lines", guard((id: string) => (mt.get(String(id))?.segments ?? []).map(lineOf)));
  ipcMain.handle("meeting:active", guard(() => mt.active()?.id ?? null));
  ipcMain.handle("meeting:list", guard((): MeetingListItem[] => mt.list().map((m) => ({ id: m.id, title: m.title, state: m.state, startedAt: m.startedAt, durationMs: m.durationMs, progress: mt.progress(m) }))));
  ipcMain.handle("meeting:notes", guard((id: string, t: string) => mt.setNotes(String(id), String(t))));
  ipcMain.handle("meeting:title", guard((id: string, t: string) => mt.setTitle(String(id), String(t))));
  ipcMain.handle("meeting:todo", guard((id: string, i: number, d: boolean) => mt.setTodo(String(id), Number(i), d === true)));
  ipcMain.handle("meeting:regenerate", guard((id: string) => mt.regenerate(String(id))));
  ipcMain.handle("meeting:copy", guard((id: string) => {
    const text = mt.markdown(String(id));
    if (SELFTEST) opened.push(text); else clipboard.writeText(text); // 시험은 사용자의 클립보드를 건드리지 않는다
  }));
  ipcMain.handle("meeting:conversation", guard((id: string) => services.meetingConversation(String(id))));
  const trackOf = (me: unknown): "mic" | "sys" => (me === true ? "mic" : "sys");
  ipcMain.handle("meeting:settings", guard(() => ({ words: services.meetingWords(), kinds: Object.entries(MEETING_KINDS).map(([id, k]) => ({ id, label: k.label })) })));
  ipcMain.handle("meeting:words", guard((t: string) => services.setMeetingWords(String(t))));
  ipcMain.handle("meeting:people", guard((id: string, t: string) => mt.setPeople(String(id), String(t))));
  ipcMain.handle("meeting:style", guard((id: string, k: string, ask: string) => mt.setStyle(String(id), String(k), String(ask))));
  const learned = new Map<string, string>(); // 마지막 바꾸기에서 단어장에 넣은 말(되돌리면 함께 뺀다)
  ipcMain.handle("meeting:edit", guard((id: string, t0: number, me: boolean, was: string, text: string) => {
    const done = mt.editLine(String(id), Number(t0), trackOf(me), String(was), String(text));
    if (done) learned.delete(String(id));
    return done;
  }));
  ipcMain.handle("meeting:replace", guard((id: string, find: string, to: string, learn: boolean) => {
    const n = mt.replaceText(String(id), String(find), String(to));
    const changed = n.lines + n.minutes > 0;
    if (changed) learned.delete(String(id));
    const added = changed && learn === true && services.learnWord(String(to));
    if (added) learned.set(String(id), names(String(to))[0]!);
    return { ...n, learned: added };
  }));
  ipcMain.handle("meeting:undo", guard((id: string) => {
    const done = mt.undo(String(id));
    const word = learned.get(String(id));
    if (done && word) services.forgetWord(word);
    learned.delete(String(id));
    return done;
  }));
  ipcMain.handle("meeting:audio", guard((id: string, t0: number, t1: number, me: boolean) => {
    const b = mt.audio(String(id), trackOf(me), Number(t0), Number(t1));
    return b ? new Uint8Array(b) : null;
  }));
  ipcMain.handle("meeting:open", guard(async (id: string) => {
    const f = mt.get(String(id))?.file;
    if (!f || !existsSync(f)) return { ok: false, message: "회의록 파일을 찾을 수 없습니다. 옮기거나 지웠을 수 있습니다." };
    if (SELFTEST) { opened.push(f); return { ok: true }; }
    const e = await shell.openPath(f);
    return e ? { ok: false, message: e } : { ok: true };
  }));
}

function notifyState(): void {
  win?.webContents.send("state:changed");
}

function registerIpc(): void {
  ipcMain.handle("state", guard(() => appState()));
  ipcMain.handle("feed:briefing", guard(() => briefingView()));
  ipcMain.handle("feed:list", guard(() => feedView()));
  ipcMain.handle("feed:seen", guard(() => { markSeen(services.map, listFeed(services.map, { limit: 200, unseenOnly: true }).map((p) => p.id)); notifyState(); }));
  ipcMain.handle("settings:me", guard((n: string) => { services.setMe(String(n)); notifyState(); }));
  ipcMain.handle("db:candidates", guard((): DbCandidateView[] =>
    services.dbCandidates().map((c) => ({ engine: c.engine, source: c.source, connectPath: c.connectPath ?? null, address: c.host ? `${c.host}${c.port ? ":" + c.port : ""}${c.database ? "/" + c.database : ""}` : null, supported: c.supported, note: c.note }))));
  ipcMain.handle("db:connect", guard((p: string) => services.connectDb(String(p))));
  ipcMain.handle("db:disconnect", guard((id: string) => { services.disconnectDb(String(id)); notifyState(); }));
  const packName = (id: string) => services.packs().packs.find((p) => p.id === id)?.name ?? id;
  const placementViews = (): PlacementView[] => services.placements().map((x) => ({ packName: packName(x.packId), agentName: x.agentName, role: x.role, unitName: x.unitName, unitType: x.unitType, reason: x.reason }));
  ipcMain.handle("update:info", guard(async () => {
    const u = updaterOrNull();
    let rollbackTo: string | null = null;
    if (u) { try { rollbackTo = (await u.check()).rollbackTo; } catch { /* 위치에 닿지 못함 */ } }
    return { version: app.getVersion(), feed: services.store.getSetting("updateFeed") ?? "", pending: pendingInstaller !== null, rollbackTo, packaged: app.isPackaged };
  }));
  ipcMain.handle("update:setFeed", guard((v: string) => { services.store.setSetting("updateFeed", String(v).trim().slice(0, 500)); }));
  ipcMain.handle("update:check", guard(() => checkUpdate()));
  ipcMain.handle("update:rollback", guard(() => doRollback()));
  ipcMain.handle("update:quitAndInstall", guard(() => { if (pendingInstaller && app.isPackaged) { quitting = true; app.quit(); } }));
  ipcMain.handle("onboard:login", guard(async (): Promise<GuidanceView> => {
    const l = await services.login(true); // 온보딩의 "다시 확인"은 기억해 둔 값이 아니라 지금 상태를 본다
    const g = await services.loginGuide();
    return { state: l.state, level: g.level, title: g.title, steps: g.steps, link: g.link ?? null };
  }));
  ipcMain.handle("onboard:recommend", guard((): PackRecView[] => {
    const all = services.packs().packs;
    return services.recommendPacks().map((r) => {
      const p = all.find((x) => x.id === r.packId);
      return { packId: r.packId, name: r.name, description: p?.description ?? "", score: r.score, recommended: r.recommended, reasons: r.reasons, agents: (p?.agents ?? []).map((a) => a.name) };
    });
  }));
  ipcMain.handle("onboard:apply", guard((ids: string[]): PlacementView[] => { services.applyPersona((Array.isArray(ids) ? ids : []).map(String)); notifyState(); return placementViews(); }));
  ipcMain.handle("onboard:first", guard(async (): Promise<FirstBriefingView> => {
    let r;
    try {
      r = await services.firstBriefing((t) => win?.webContents.send("onboard:progress", t));
    } catch (e) {
      return { read: 0, failed: 0, items: 0, remaining: 0, sections: [], entries: 0, ms: 0, error: e instanceof Error ? e.message : String(e) };
    }
    return { read: r.read, failed: r.failed, items: r.items, remaining: r.remaining, sections: r.briefing.sections.map((s) => s.title), entries: r.briefing.sections.reduce((n, s) => n + s.entries.length, 0), ms: r.ms };
  }));
  ipcMain.handle("onboard:finish", guard(() => { services.finishOnboarding(); notifyState(); }));
  ipcMain.handle("persona:status", guard((): PersonaStatus => {
    const { packs, errors } = services.packs();
    return { selected: services.selectedPacks().map((p) => p.id), packs: packs.map((p) => ({ id: p.id, name: p.name, description: p.description })), errors, placements: placementViews() };
  }));
  const KIND_LABEL: Record<string, string> = { jira: "Jira", github: "GitHub", gitlab: "GitLab", gchat: "Google Chat", figma: "Figma" };
  ipcMain.handle("connectors:list", guard((): ConnectorView[] =>
    services.connectors.store.list().map((c) => {
      const info = services.connectors.store.syncInfo(c.id);
      const items = services.connectors.store.items({ connId: c.id, limit: 100000 });
      return {
        id: c.id, kind: c.kind, label: KIND_LABEL[c.kind] ?? c.kind, name: c.name, status: c.status, who: c.who, lastOkAt: c.lastOkAt, lastError: c.lastError, lastSyncAt: info.lastSyncAt,
        items: items.length, openMine: items.filter((i) => i.open && i.mine).length, detail: c.config.baseUrl ?? "",
      };
    })));
  ipcMain.handle("connectors:connect", guard(async (i: ConnectInput) => {
    const config = { baseUrl: i.baseUrl?.trim() || undefined, flavor: i.flavor, email: i.email?.trim() || undefined, displayName: i.displayName?.trim() || undefined, fileKeys: i.fileKeys ? String(i.fileKeys).split(/[\s,]+/).filter(Boolean) : undefined };
    const r = await services.connectors.connect({ kind: i.kind, name: i.name?.trim() || undefined, config, token: String(i.token) });
    if (r.ok) { try { await services.connectors.sync(r.connection.id); services.rebuildBriefing(); } catch { /* 연결은 됐다. 동기화 오류는 연결 목록에 표시된다 */ } }
    notifyState();
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }));
  ipcMain.handle("connectors:oauth", guard(async (i: { clientId: string; clientSecret: string; displayName?: string }) => {
    const r = await services.connectors.connectOAuth({
      kind: "gchat", config: { displayName: i.displayName?.trim() || undefined }, authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token",
      clientId: String(i.clientId).trim(), clientSecret: String(i.clientSecret).trim() || undefined,
      scopes: ["https://www.googleapis.com/auth/chat.spaces.readonly", "https://www.googleapis.com/auth/chat.messages", "https://www.googleapis.com/auth/chat.messages.readonly"],
      openBrowser: (url) => { if (!url.startsWith("https://accounts.google.com/")) throw new Error("허용되지 않은 로그인 주소"); void shell.openExternal(url); },
    });
    if (r.ok) { await services.connectors.sync(r.connection.id); services.rebuildBriefing(); }
    notifyState();
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }));
  ipcMain.handle("connectors:disconnect", guard(async (id: string) => { await services.connectors.disconnect(String(id)); services.rebuildBriefing(); notifyState(); }));
  ipcMain.handle("connectors:sync", guard(async (id: string) => { const r = await services.connectors.sync(String(id)); if (r.added + r.changed > 0) services.rebuildBriefing(); notifyState(); return { ok: r.ok, fetched: r.fetched, added: r.added, changed: r.changed, ...(r.error ? { error: r.error } : {}) }; }));
  ipcMain.handle("ext:inbox", guard((): ExtCardView[] =>
    services.ext.queue.list("pending", 100).map((r) => ({ id: r.id, connName: r.connName, kind: r.action.kind, preview: r.preview, opHash: r.opHash, createdAt: r.createdAt }))));
  ipcMain.handle("ext:approve", guard(async (id: number, hash: string) => { const r = await services.ext.approver.approve(Number(id), String(hash)); notifyState(); return { ok: r.ok, message: r.message }; }));
  ipcMain.handle("ext:reject", guard((id: number) => { services.ext.approver.reject(Number(id)); notifyState(); }));
  // 브라우저로 여는 것은 우리가 가져온 항목의 주소뿐이다
  ipcMain.handle("link:open", guard(async (url: string) => {
    const u = String(url);
    const known = services.connectors.store.items({ limit: 100000 }).some((i) => i.url === u);
    if (!known || !/^https?:\/\//.test(u)) return { ok: false };
    if (SELFTEST) { opened.push(u); return { ok: true }; }
    await shell.openExternal(u);
    return { ok: true };
  }));
  ipcMain.handle("grants:access", guard(async (id: string, a: "read" | "readwrite") => {
    const g = services.grants.list().find((x) => x.id === String(id));
    if (!g) return;
    const want = a === "readwrite" ? "readwrite" : "read";
    // 쓰기 허락은 화면의 단추만으로 바뀌지 않게 메인 프로세스가 한 번 더 묻는다
    if (want === "readwrite" && g.access !== "readwrite" && !SELFTEST) {
      const r = await dialog.showMessageBox(win as BrowserWindow, { type: "question", buttons: ["쓰기 허락", "취소"], defaultId: 1, cancelId: 1, title: "쓰기 허락", message: `'${g.name}' 폴더에 쓰기를 허락할까요?`, detail: "허락해도 Dr.Co 는 승인함에서 승인한 변경만 실행하고, 실행 전 원본을 백업합니다." });
      if (r.response !== 0) return;
    }
    try { services.grants.add(g.path, want); } catch { /* 폴더가 없어졌으면 그대로 둔다 */ }
    notifyState();
  }));
  ipcMain.handle("writes:inbox", guard((): WriteCardView[] => {
    const dg = new Map(services.delegations.list().map((d) => [d.id, d.name]));
    return services.writes.queue.list("pending", 200).map((r) => ({
      id: r.id, batchId: r.batchId, origin: r.origin, delegation: r.delegationId ? dg.get(r.delegationId) ?? "위임" : null, kind: r.op.kind,
      title: r.preview.title, lines: r.preview.lines, opHash: r.opHash, createdAt: r.createdAt,
    }));
  }));
  ipcMain.handle("writes:approve", guard((id: number, hash: string) => { const r = services.writes.approver.approve(Number(id), String(hash)); notifyState(); return { ok: r.ok, message: r.message }; }));
  // 묶음 승인도 화면에 보였던 카드(번호와 내용 해시)만 실행한다. 그 뒤에 추가된 요청은 실행하지 않는다.
  ipcMain.handle("writes:approveBatch", guard((items: { id: number; opHash: string }[]) => {
    let done = 0;
    let failed = 0;
    for (const it of Array.isArray(items) ? items.slice(0, 200) : []) {
      if (services.writes.approver.approve(Number(it.id), String(it.opHash)).ok) done++; else failed++;
    }
    notifyState();
    return { done, failed };
  }));
  ipcMain.handle("writes:reject", guard((id: number) => { services.writes.approver.reject(Number(id)); notifyState(); }));
  ipcMain.handle("writes:journal", guard((): JournalView[] =>
    services.writes.approver.journal(40).map((j) => ({ id: j.id, at: j.at, kind: j.kind, label: `${rootName(j.rootId)}/${j.rel}${j.moveToRel ? " → " + j.moveToRel : ""}`, undone: !!j.undoneAt, undoError: j.undoError }))));
  ipcMain.handle("writes:undo", guard((id: number) => { const r = services.writes.approver.undo(Number(id)); notifyState(); return r; }));
  ipcMain.handle("delegations:list", guard((): DelegationView[] =>
    services.delegations.list().map((d) => ({ id: d.id, name: d.name, folder: `${rootName(d.rootId)}${d.rel ? "/" + d.rel : ""}`, instruction: d.instruction, weekday: d.weekday, time: d.time, enabled: d.enabled, lastRunAt: d.lastRunAt }))));
  ipcMain.handle("delegations:create", guard((o: { name: string; rootId: string; rel: string; instruction: string; weekday: number; time: string }) => {
    const r = services.delegations.create({ name: String(o.name), rootId: String(o.rootId), rel: String(o.rel ?? ""), instruction: String(o.instruction), weekday: Number(o.weekday), time: String(o.time) });
    notifyState();
    return r.ok ? { ok: true } : { ok: false, message: r.message };
  }));
  ipcMain.handle("delegations:remove", guard((id: number) => { services.delegations.remove(Number(id)); notifyState(); }));
  ipcMain.handle("delegations:run", guard(async (id: number) => {
    const d = services.delegations.get(Number(id));
    if (!d) return { proposed: 0, denied: 0, error: "없는 위임" };
    const r = await services.delegations.runOne(d, "user-delegation");
    notifyState();
    return { proposed: r.proposed, denied: r.denied, ...(r.error ? { error: r.error } : {}) };
  }));
  ipcMain.handle("conv:create", guard(() => services.store.createConversation()));
  ipcMain.handle("conv:messages", guard((id: string) => services.store.messages(String(id))));
  ipcMain.handle("conv:delete", guard((id: string) => {
    if (services.meetings.active()?.convId === String(id)) return false; // 녹음 중인 카드가 사라지면 끝낼 수 없다
    running.get(String(id))?.abort();
    services.store.deleteConversation(String(id));
    notifyState();
    return true;
  }));
  ipcMain.handle("chat:ask", guard(async (id: string, text: string) => {
    const convId = String(id);
    if (running.has(convId)) return;
    const ac = new AbortController();
    running.set(convId, ac);
    try {
      for await (const event of services.engine.ask(convId, String(text), ac.signal)) win?.webContents.send("chat:event", { convId, event: event as AskEvent });
    } catch (e) {
      win?.webContents.send("chat:event", { convId, event: { type: "error", code: "failed", message: e instanceof Error ? e.message : String(e) } });
    } finally {
      running.delete(convId);
      notifyState();
    }
  }));
  ipcMain.handle("chat:cancel", guard((id: string) => { running.get(String(id))?.abort(); }));
  ipcMain.handle("grants:add", guard(async () => {
    const pick = SELFTEST && env("DRCO_SELFTEST_GRANT")
      ? { canceled: false, filePaths: [env("DRCO_SELFTEST_GRANT")] }
      : await dialog.showOpenDialog(win as BrowserWindow, { title: "Dr.Co 가 볼 수 있는 폴더 선택", properties: ["openDirectory"] });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, message: "선택하지 않았다" };
    try {
      // 이미 허락한 폴더를 다시 고르면 지금의 등급(읽기+쓰기일 수 있다)을 그대로 둔다
      const picked = pick.filePaths[0];
      const had = services.grants.list().find((g) => g.path.toLowerCase() === picked.toLowerCase());
      services.grants.add(picked, had?.access ?? "read");
    } catch (e) {
      return { ok: false, message: e instanceof GrantError ? e.message : "폴더를 허락하지 못했다" };
    }
    void services.rescan();
    notifyState();
    return { ok: true };
  }));
  ipcMain.handle("discover:run", guard(async (includeDeclined: boolean) => (await services.discoverFolders(includeDeclined === true)).map((f) => ({ path: f.path, name: f.name, reason: f.reason }))));
  ipcMain.handle("discover:accept", guard((paths: string[]) => {
    const added = services.acceptDiscovered(Array.isArray(paths) ? paths.map(String) : []);
    if (added) void services.rescan();
    notifyState();
    return { added };
  }));
  ipcMain.handle("grants:remove", guard((id: string) => { services.grants.remove(String(id)); void services.rescan(); notifyState(); }));
  ipcMain.handle("excludes:add", guard((p: string, k: "dir" | "file") => { services.grants.addExclude(String(p).trim(), k === "file" ? "file" : "dir"); void services.rescan(); notifyState(); }));
  ipcMain.handle("excludes:remove", guard((p: string, k: "dir" | "file") => { services.grants.removeExclude(String(p), k === "file" ? "file" : "dir"); void services.rescan(); notifyState(); }));
  const openSource = (reveal: boolean) => async (label: string) => {
    const r = services.engine.resolveSource(String(label));
    if (!r.ok) return { ok: false, message: r.message };
    if (SELFTEST) {
      opened.push(r.real);
      return { ok: true };
    }
    if (reveal) shell.showItemInFolder(r.real);
    else {
      const err = await shell.openPath(r.real);
      if (err) return { ok: false, message: err };
    }
    return { ok: true };
  };
  ipcMain.handle("source:open", guard(openSource(false)));
  ipcMain.handle("source:reveal", guard(openSource(true)));
}

/** 시험 모드에서 "열기"를 눌렀을 때 실제로 열지 않고 기록한다 */
export const opened: string[] = [];
export const notified: { title: string; body: string; postId: number }[] = [];

function createWindow(): void {
  win = new BrowserWindow({
    width: 1000, height: 720, minWidth: 720, minHeight: 480, title: "Dr.Co", backgroundColor: "#ffffff", show: false,
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  // 자체 시험은 화면이 실제로 그려져야 스크린샷이 찍히므로 포커스를 뺏지 않고 띄운다
  if (SELFTEST) win.once("ready-to-show", () => win?.showInactive());
  else win.once("ready-to-show", () => win?.show());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("close", (e) => {
    if (!quitting && !SELFTEST) {
      e.preventDefault();
      win?.hide();
    }
  });
  void win.loadFile(rendererFile);
}

// ── 화면 컨텍스트: 전역 단축키 오버레이 ──
let overlay: BrowserWindow | null = null;
let overlayId = 0;
let overlayCtx: ScreenContext | null = null;
let overlayConv: string | null = null;
let overlayAbort: AbortController | null = null;
let hotkeyOk = false;
/** 오버레이를 부르기 직전에 앞에 있던 (Dr.Co 가 아닌) 창. 오버레이를 닫으면 여기로 돌아간다 */
let prevFg: { hwnd: number } | null = null;
/** 가장 최근에 앞에 있던 Dr.Co 가 아닌 창(부른 순간의 정보 한 건만 기억한다) */
let lastFg: Foreground | null = null;
const overlayFile = join(__dirname, "..", "renderer", "overlay.html");
const HOTKEY = process.env.DRCO_HOTKEY || "Control+Alt+D";
/** 시험이 지연을 재는 기록 */
export const overlayStats = { invokedAt: 0, shownAt: 0, paintedAt: 0, lastCtx: null as ScreenContext | null, count: 0, history: [] as { invokedAt: number; shownAt: number; paintedAt: number; ctx: ScreenContext | null; fg: unknown }[] };

function trustedOverlay(e: IpcMainInvokeEvent): boolean {
  return (e.senderFrame?.url ?? "").endsWith("renderer/overlay.html") && e.sender === overlay?.webContents;
}
const guardOv = <A extends unknown[], R>(fn: (...a: A) => Promise<R> | R) => (e: IpcMainInvokeEvent, ...a: A): Promise<R> | R => {
  if (!trustedOverlay(e)) throw new Error("허용되지 않은 호출");
  return fn(...a);
};

function createOverlay(): void {
  overlay = new BrowserWindow({
    width: 660, height: 120, show: false, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true, fullscreenable: false, title: "Dr.Co 오버레이", backgroundColor: "#ffffff",
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  overlay.setMenuBarVisibility(false);
  overlay.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  overlay.webContents.on("will-navigate", (e) => e.preventDefault());
  overlay.on("blur", () => { if (!overlayAbort && !SELFTEST) overlay?.hide(); });
  overlay.on("show", () => { overlayStats.shownAt = Date.now(); const h = overlayStats.history.at(-1); if (h && !h.shownAt) h.shownAt = overlayStats.shownAt; });
  void overlay.loadFile(overlayFile);
}

function overlayView(c: ScreenContext): OverlayView {
  const chips: string[] = [];
  if (c.app && c.source !== "folder") chips.push(`앱: ${c.app.exe}`);
  if (c.page) chips.push(`페이지: ${c.page.title || c.page.url}`.slice(0, 80));
  if (c.page?.selection) chips.push(`선택 영역 ${c.page.selection.length}자`);
  if (c.ext) chips.push(c.ext.label);
  if (c.folder) chips.push(`폴더: ${c.folder.label}`);
  if (c.file) chips.push(`파일: ${c.file}`);
  return { id: overlayId, source: c.source, chips, hasContext: c.text !== "" };
}

/** 사용자가 단축키·확장·우클릭 메뉴로 부른 순간에만 화면 정보를 모아 오버레이를 띄운다 */
async function invokeOverlay(src: { page?: PageContext; folderArg?: string } = {}): Promise<void> {
  overlayStats.invokedAt = Date.now();
  overlayStats.count++;
  // 호출 기록(화면 정보 포함)은 자체 시험에서만 남긴다. 평소에는 부른 순간의 정보를 쌓아 두지 않는다.
  if (SELFTEST) overlayStats.history.push({ invokedAt: overlayStats.invokedAt, shownAt: 0, paintedAt: 0, ctx: null, fg: null });
  if (!overlay || overlay.isDestroyed()) createOverlay();
  // 오버레이가 앞으로 나오기 전에 지금 앞에 있는 창을 알아 둔다
  const fg = src.page || src.folderArg ? null : await services.foreground.query(400);
  const isSelf = !!fg && SELF_EXES.includes(fg.exe);
  if (src.page || src.folderArg) { lastFg = null; prevFg = null; } // 확장·우클릭 메뉴로 부른 경우: 예전에 기억한 창으로 돌아가지 않는다
  else if (fg && !isSelf) { lastFg = fg; prevFg = fg.hwnd ? { hwnd: fg.hwnd } : null; }
  // 오버레이(Dr.Co 자신)가 이미 앞에 있을 때 다시 부르면, 그 전에 앞에 있던 창을 기준으로 삼는다
  const fgUse = isSelf ? lastFg : fg;
  const ctx = services.screenContext({ fg: fgUse, page: src.page ?? null, folderArg: src.folderArg ?? null });
  overlayCtx = ctx;
  if (SELFTEST) {
    overlayStats.lastCtx = ctx;
    const hist = overlayStats.history.at(-1);
    if (hist) { hist.ctx = ctx; hist.fg = fg; }
  }
  overlayConv = null;
  overlayAbort?.abort();
  overlayAbort = null;
  overlayId++;
  const o = overlay as BrowserWindow;
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  o.setBounds({ x: Math.round(d.workArea.x + (d.workArea.width - 660) / 2), y: Math.round(d.workArea.y + d.workArea.height * 0.18), width: 660, height: 120 });
  if (!SELFTEST || SELFTEST === "overlay") { o.show(); o.focus(); } else { o.showInactive(); }
  const send = () => o.webContents.send("overlay:show", overlayView(ctx));
  if (o.webContents.isLoading()) o.webContents.once("did-finish-load", send); else send();
}

/** 오버레이를 닫고 부르기 전에 쓰던 창으로 돌아간다 */
export function hideOverlay(): void {
  overlay?.hide();
  const p = prevFg;
  if (p) void services.foreground.restore(p.hwnd).catch(() => undefined);
}

function registerOverlayIpc(): void {
  ipcMain.handle("overlay:ask", guardOv(async (text: string) => {
    const o = overlay as BrowserWindow;
    if (!overlayConv) overlayConv = services.store.createConversation().id;
    const convId = overlayConv;
    if (running.has(convId)) return; // 같은 대화에 답이 진행 중이면 겹쳐 묻지 않는다
    o.setSize(660, 380);
    overlayAbort = new AbortController();
    const ac = overlayAbort;
    running.set(convId, ac);
    const ctxText = overlayCtx?.text || undefined;
    const id = overlayId; // 이번 호출 번호. 답이 늦게 와도 다음 호출의 화면에 섞이지 않게 함께 보낸다
    const send = (event: AskEvent) => { if (!o.isDestroyed()) o.webContents.send("overlay:event", { id, event }); };
    try {
      for await (const event of services.engine.ask(convId, String(text), ac.signal, { context: ctxText, pageContext: !!overlayCtx?.page })) send(event as AskEvent);
    } catch (e) {
      send({ type: "error", code: "failed", message: e instanceof Error ? e.message : String(e) });
    } finally {
      running.delete(convId);
      if (overlayAbort === ac) overlayAbort = null;
      notifyState();
    }
  }));
  ipcMain.handle("overlay:cancel", guardOv(() => { overlayAbort?.abort(); }));
  ipcMain.handle("overlay:hide", guardOv(() => { hideOverlay(); }));
  ipcMain.handle("overlay:openInApp", guardOv(() => {
    overlay?.hide();
    showWindow();
    if (overlayConv) win?.webContents.send("open:conversation", overlayConv);
  }));
  ipcMain.on("overlay:painted", (e) => { if (e.sender === overlay?.webContents) { overlayStats.paintedAt = Date.now(); const h = overlayStats.history.at(-1); if (h && !h.paintedAt) h.paintedAt = overlayStats.paintedAt; } });
}

function registerHotkey(): void {
  try {
    hotkeyOk = globalShortcut.register(HOTKEY, () => { void invokeOverlay(); });
  } catch {
    hotkeyOk = false;
  }
}

function appCommand(): string {
  return app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${app.getAppPath()}"`;
}
/** 개발 중에는 저장소 루트, 설치본에서는 앱 폴더(stage)에 packs/·packages/screen 이 함께 들어 있다 */
const APP_ROOT = app.isPackaged ? join(__dirname, "..") : join(__dirname, "..", "..", "..");
const screenPkg = join(APP_ROOT, "packages", "screen");

function registerScreenIpc(): void {
  ipcMain.handle("screen:status", guard((): ScreenStatus => {
    const r = nativeHostRegistered();
    return { hotkey: HOTKEY.replace("Control", "Ctrl"), hotkeyOk, browserRegistered: !!(r.chrome || r.edge), explorerMenu: explorerMenuCommand() !== null, extensionDir: join(screenPkg, "extension") };
  }));
  ipcMain.handle("screen:registerBrowser", guard(() => {
    try {
      registerNativeHost({ dir: join(app.getPath("userData"), "native-host"), hostScript: join(screenPkg, "host", "host.cjs"), nodeExe: process.execPath, bridgeFile: join(app.getPath("userData"), "bridge.json") });
      return { ok: true, extensionDir: join(screenPkg, "extension") };
    } catch (e) {
      return { ok: false, extensionDir: join(screenPkg, "extension"), error: e instanceof Error ? e.message : String(e) };
    }
  }));
  ipcMain.handle("screen:explorerMenu", guard((on: boolean) => {
    try {
      if (on) registerExplorerMenu({ command: appCommand() }); else unregisterExplorerMenu();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }));
}

function showWindow(): void {
  if (!win || win.isDestroyed()) createWindow();
  win?.show();
  win?.focus();
}

function createTray(): void {
  tray = new Tray(nativeImage.createFromPath(iconFile));
  tray.setToolTip("Dr.Co");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Dr.Co 열기", click: showWindow },
    { label: "지금 화면에 대해 묻기", click: () => { void invokeOverlay(); } },
    { type: "separator" },
    { label: "종료", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on("click", showWindow);
}

if (!app.requestSingleInstanceLock() && !SELFTEST) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const folder = askArgFromArgv(argv);
    if (folder) void invokeOverlay({ folderArg: folder });
    else showWindow();
  });
  void app.whenReady().then(async () => {
    services = new Services({
      userData: app.getPath("userData"),
      packsDirs: [env("DRCO_PACKS_DIR") || join(APP_ROOT, "packs")],
      model: env("DRCO_MODEL") || undefined,
      effort: env("DRCO_EFFORT") === "low" || env("DRCO_EFFORT") === "medium" ? (env("DRCO_EFFORT") as "low" | "medium") : undefined,
      memoryVault: env("DRCO_VAULT") === "memory",
      vaultPrefix: env("DRCO_VAULT_PREFIX"),
      autoIndex: !SELFTEST || SELFTEST === "briefing",
      meeting: { outDir: SELFTEST ? join(app.getPath("userData"), "회의록") : join(app.getPath("documents"), "Dr.Co 회의록"), whisperDir: env("DRCO_WHISPER_DIR") || (app.isPackaged ? join(APP_ROOT, "whisper") : join(APP_ROOT, "tests", ".whisper")), worker: join(__dirname, "whisper-worker.mjs") },
      // 자체 시험은 이 PC를 훑지 않는다: 시험이 준 폴더의 부모만 본다
      discoverPlaces: SELFTEST ? () => (env("DRCO_SELFTEST_GRANT") ? [{ path: dirname(env("DRCO_SELFTEST_GRANT") as string), mode: "children" as const }] : []) : undefined,
    });
    // 자체 시험(온보딩 시험 제외)은 온보딩을 이미 마친 상태로 시작한다
    if (SELFTEST && SELFTEST !== "onboard") services.store.setSetting("onboarded", "1");
    if (SELFTEST && env("DRCO_SELFTEST_LOGIN") === "login_required") services.loginOverride = { state: "login_required", reason: "시험" };
    if (SELFTEST && env("DRCO_SELFTEST_LOGIN") === "not_installed") services.loginOverride = { state: "not_installed", reason: "시험" };
    services.onChange(notifyState);
    services.setIdleProbe(() => powerMonitor.getSystemIdleTime() >= 120);
    services.setNotifier({
      notify: (n) => {
        if (SELFTEST) { notified.push(n); return; }
        if (!Notification.isSupported()) return;
        const note = new Notification({ title: n.title, body: n.body, silent: false });
        note.on("click", () => { showWindow(); win?.webContents.send("state:changed"); win?.webContents.send("open:briefing"); liveNotes.delete(note); });
        note.on("close", () => liveNotes.delete(note));
        liveNotes.add(note); // 눌릴 때까지 알림 객체가 사라지지 않게 잡아 둔다
        note.show();
      },
    });
    registerIpc();
    registerMeeting();
    if (!SELFTEST) setTimeout(() => { if (!quitting) services.warmUpOnce(app.getVersion()); }, 5000);
    registerOverlayIpc();
    registerScreenIpc();
    services.onPage = (p) => { void invokeOverlay({ page: p }); };
    createWindow();
    createTray();
    createOverlay();
    registerHotkey();
    void services.bridge.start();
    void services.foreground.start().catch(() => undefined);
    const askArg = askArgFromArgv(process.argv);
    if (askArg && !SELFTEST) void invokeOverlay({ folderArg: askArg });
    if (SELFTEST === "update" || SELFTEST === "rollback") {
      // 설치된 앱의 업데이트·되돌리기 시험: 위치를 정하고 새 버전을 받거나 이전 버전을 고른 뒤 끝낸다. 설치는 종료할 때 일어난다.
      services.store.setSetting("updateFeed", env("DRCO_SELFTEST_FEED") ?? "");
      const r = SELFTEST === "update" ? await checkUpdate() : await doRollback();
      writeFileSync(env("DRCO_SELFTEST_OUT") as string, JSON.stringify({ ...r, current: app.getVersion() }));
      quitting = true;
      app.quit();
    } else if (SELFTEST) {
      if (SELFTEST === "briefing") void services.start();
      const { runSelftest } = await import("./selftest.js");
      await runSelftest(SELFTEST, { win: win as BrowserWindow, overlay: () => overlay, overlayStats, invokeOverlay, hideOverlay, hotkey: () => ({ key: HOTKEY, ok: hotkeyOk }), services, opened, notified, quit: () => { quitting = true; app.quit(); } });
    } else {
      void services.start();
    }
  });
  if (app.isPackaged) {
    // 켠 뒤 2분, 그 뒤 6시간마다 새 버전을 확인한다(위치가 설정된 경우만)
    setTimeout(() => { void checkUpdate(); }, 120_000).unref();
    setInterval(() => { void checkUpdate(); }, 6 * 3600_000).unref();
  }
  app.on("before-quit", () => { quitting = true; });
  app.on("window-all-closed", () => { /* 트레이에 남는다 */ });
  app.on("will-quit", () => {
    if (pendingInstaller && app.isPackaged) {
      try { services.store.setSetting("lastUpdateFrom", app.getVersion()); updaterOrNull()?.markApplied(pendingVersion(pendingInstaller), pendingInstaller); } catch { /* 보관하지 못해도 설치는 한다 */ }
      runInstaller(pendingInstaller);
    }
    globalShortcut.unregisterAll();
    for (const ac of running.values()) ac.abort(); // 진행 중인 답을 멈춘 뒤 닫는다
    overlayAbort?.abort();
    tray?.destroy();
    services?.close();
  });
}
