import { contextBridge, ipcRenderer } from "electron";
import type { AskEvent, DrcoApi, OverlayApi, OverlayView } from "./ipc.js";

const api: DrcoApi = {
  state: () => ipcRenderer.invoke("state"),
  createConversation: () => ipcRenderer.invoke("conv:create"),
  messages: (id) => ipcRenderer.invoke("conv:messages", id),
  deleteConversation: (id) => ipcRenderer.invoke("conv:delete", id),
  ask: (id, text) => ipcRenderer.invoke("chat:ask", id, text),
  cancel: (id) => ipcRenderer.invoke("chat:cancel", id),
  addFolder: () => ipcRenderer.invoke("grants:add"),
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
  setBrain: (id: string) => ipcRenderer.invoke("brain:set", id),
  brainLogin: () => ipcRenderer.invoke("brain:login"),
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
