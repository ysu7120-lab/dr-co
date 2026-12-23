import { contextBridge, ipcRenderer } from "electron";
import type { AskEvent, DrcoApi, OverlayApi, OverlayView } from "./ipc.js";

const api: DrcoApi = {
  state: () => ipcRenderer.invoke("state"),
  createConversation: () => ipcRenderer.invoke("conv:create"),
  messages: (id) => ipcRenderer.invoke("conv:messages", id),
  deleteConversation: (id) => ipcRenderer.invoke("conv:delete", id),
  ask: (id, text) => ipcRenderer.invoke("chat:ask", id, text),
  cancel: (id) => ipcRenderer.invoke("chat:cancel", id),
  meetingPrepare: () => ipcRenderer.invoke("meeting:prepare"),
  meetingArm: () => ipcRenderer.invoke("meeting:arm"),
  meetingStart: (c) => ipcRenderer.invoke("meeting:start", c),
  meetingPcm: (id, t, b) => ipcRenderer.invoke("meeting:pcm", id, t, b),
  meetingStop: (id) => ipcRenderer.invoke("meeting:stop", id),
  meetingRetry: (id) => ipcRenderer.invoke("meeting:retry", id),
  meetingErase: (id) => ipcRenderer.invoke("meeting:erase", id),
  meetingGet: (id) => ipcRenderer.invoke("meeting:get", id),
  meetingLines: (id) => ipcRenderer.invoke("meeting:lines", id),
  meetingOpen: (id) => ipcRenderer.invoke("meeting:open", id),
  meetingActive: () => ipcRenderer.invoke("meeting:active"),
  meetingList: () => ipcRenderer.invoke("meeting:list"),
  meetingNotes: (id, t) => ipcRenderer.invoke("meeting:notes", id, t),
  meetingTitle: (id, t) => ipcRenderer.invoke("meeting:title", id, t),
  meetingTodo: (id, i, d) => ipcRenderer.invoke("meeting:todo", id, i, d),
  meetingRegenerate: (id) => ipcRenderer.invoke("meeting:regenerate", id),
  meetingCopy: (id) => ipcRenderer.invoke("meeting:copy", id),
  meetingConversation: (id) => ipcRenderer.invoke("meeting:conversation", id),
  onOpenMeeting: (cb) => { ipcRenderer.on("open:meeting", (_e, id: string) => cb(id)); },
  onMeeting: (cb) => { ipcRenderer.on("meeting:changed", (_e, v) => cb(v)); },
  addFolder: () => ipcRenderer.invoke("grants:add"),
  discoverFolders: (all) => ipcRenderer.invoke("discover:run", all),
  acceptFolders: (paths) => ipcRenderer.invoke("discover:accept", paths),
  removeFolder: (id) => ipcRenderer.invoke("grants:remove", id),
  addExclude: (p, k) => ipcRenderer.invoke("excludes:add", p, k),
  removeExclude: (p, k) => ipcRenderer.invoke("excludes:remove", p, k),
  openSource: (label) => ipcRenderer.invoke("source:open", label),
  revealSource: (label) => ipcRenderer.invoke("source:reveal", label),
  briefing: () => ipcRenderer.invoke("feed:briefing"),
  feed: () => ipcRenderer.invoke("feed:list"),
  markFeedSeen: () => ipcRenderer.invoke("feed:seen"),
  setMe: (n) => ipcRenderer.invoke("settings:me", n),
  connectorList: () => ipcRenderer.invoke("connectors:list"),
  connectorConnect: (i) => ipcRenderer.invoke("connectors:connect", i),
  connectorOAuth: (i) => ipcRenderer.invoke("connectors:oauth", i),
  connectorDisconnect: (id) => ipcRenderer.invoke("connectors:disconnect", id),
  connectorSync: (id) => ipcRenderer.invoke("connectors:sync", id),
  extInbox: () => ipcRenderer.invoke("ext:inbox"),
  extApprove: (id, h) => ipcRenderer.invoke("ext:approve", id, h),
  extReject: (id) => ipcRenderer.invoke("ext:reject", id),
  openLink: (u) => ipcRenderer.invoke("link:open", u),
  screenStatus: () => ipcRenderer.invoke("screen:status"),
  screenRegisterBrowser: () => ipcRenderer.invoke("screen:registerBrowser"),
  screenExplorerMenu: (on) => ipcRenderer.invoke("screen:explorerMenu", on),
  onOpenBriefing: (cb) => {
    ipcRenderer.on("open:briefing", () => cb());
  },
  onOpenConversation: (cb) => {
    ipcRenderer.on("open:conversation", (_e, id: string) => cb(id));
  },
  onboardLogin: () => ipcRenderer.invoke("onboard:login"),
  updateInfo: () => ipcRenderer.invoke("update:info"),
  updateSetFeed: (v: string) => ipcRenderer.invoke("update:setFeed", v),
  updateCheck: () => ipcRenderer.invoke("update:check"),
  updateRollback: () => ipcRenderer.invoke("update:rollback"),
  updateQuitAndInstall: () => ipcRenderer.invoke("update:quitAndInstall"),
  onboardRecommend: () => ipcRenderer.invoke("onboard:recommend"),
  onboardApply: (ids) => ipcRenderer.invoke("onboard:apply", ids),
  onboardFirst: () => ipcRenderer.invoke("onboard:first"),
  onboardFinish: () => ipcRenderer.invoke("onboard:finish"),
  personaStatus: () => ipcRenderer.invoke("persona:status"),
  onProgress: (cb) => {
    ipcRenderer.on("onboard:progress", (_e, t: string) => cb(t));
  },
  setAccess: (id, a) => ipcRenderer.invoke("grants:access", id, a),
  inbox: () => ipcRenderer.invoke("writes:inbox"),
  approve: (id, h) => ipcRenderer.invoke("writes:approve", id, h),
  approveBatch: (b) => ipcRenderer.invoke("writes:approveBatch", b),
  reject: (id) => ipcRenderer.invoke("writes:reject", id),
  journal: () => ipcRenderer.invoke("writes:journal"),
  undo: (id) => ipcRenderer.invoke("writes:undo", id),
  delegationList: () => ipcRenderer.invoke("delegations:list"),
  delegationCreate: (o) => ipcRenderer.invoke("delegations:create", o),
  delegationRemove: (id) => ipcRenderer.invoke("delegations:remove", id),
  delegationRun: (id) => ipcRenderer.invoke("delegations:run", id),
  dbCandidates: () => ipcRenderer.invoke("db:candidates"),
  dbConnect: (p) => ipcRenderer.invoke("db:connect", p),
  dbDisconnect: (id) => ipcRenderer.invoke("db:disconnect", id),
  onEvent: (cb) => {
    ipcRenderer.on("chat:event", (_e, payload: { convId: string; event: AskEvent }) => cb(payload));
  },
  onState: (cb) => {
    ipcRenderer.on("state:changed", () => cb());
  },
};
// 창마다 자기 것만 받는다: 메인 화면은 drco, 오버레이 창은 drcoOverlay
const isOverlay = location.pathname.endsWith("/overlay.html");
if (!isOverlay) contextBridge.exposeInMainWorld("drco", api);
const overlay: OverlayApi = {
  ask: (t) => ipcRenderer.invoke("overlay:ask", t),
  cancel: () => ipcRenderer.invoke("overlay:cancel"),
  hide: () => ipcRenderer.invoke("overlay:hide"),
  openInApp: () => ipcRenderer.invoke("overlay:openInApp"),
  painted: (id) => ipcRenderer.send("overlay:painted", id),
  onShow: (cb) => { ipcRenderer.on("overlay:show", (_e, v: OverlayView) => cb(v)); },
  onEvent: (cb) => { ipcRenderer.on("overlay:event", (_e, e: { id: number; event: AskEvent }) => cb(e)); },
};
if (isOverlay) contextBridge.exposeInMainWorld("drcoOverlay", overlay);
