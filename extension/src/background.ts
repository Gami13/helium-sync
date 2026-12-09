import type {
  BookmarkNode,
  BookmarkRoot,
  DeviceExtensionsSnapshot,
  DeviceTabsSnapshot,
  PopupMessage,
  PopupResponse,
  SyncConfig,
  SyncState,
  SyncedExtension,
  SyncedTab,
  SyncedWindow,
} from "./types";

const ALARM_HEARTBEAT = "helium-sync-heartbeat";
const DEFAULT_CONFIG: SyncConfig = { serverUrl: "https://sync.gami.ovh", token: "", deviceName: "" };
const IGNORED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "helium://",
  "edge://",
  "brave://",
  "devtools://",
  "view-source:",
  "about:",
];

let isApplyingRemote = false;
let bookmarkSyncInFlight = false;

// ---------------------------------------------------------------------------
// Storage & HTTP Helpers
// ---------------------------------------------------------------------------

async function getConfig(): Promise<SyncConfig> {
  const { config } = await chrome.storage.local.get("config");
  return { ...DEFAULT_CONFIG, ...(config as Partial<SyncConfig> | undefined) };
}

async function saveConfig(partial: Partial<SyncConfig>): Promise<SyncConfig> {
  const cur = await getConfig();
  const next: SyncConfig = {
    serverUrl: (partial.serverUrl ?? cur.serverUrl).trim().replace(/\/+$/, ""),
    token: (partial.token ?? cur.token).trim(),
    deviceName: (partial.deviceName ?? cur.deviceName).trim(),
  };
  await chrome.storage.local.set({ config: next });
  return next;
}

async function getSyncState(): Promise<SyncState> {
  const { syncState } = await chrome.storage.local.get("syncState");
  return {
    lastSyncAt: null,
    lastError: null,
    bookmarksRevision: 0,
    lastSyncedTreeHash: null,
    remoteTabs: { devices: {} },
    remoteExtensions: { devices: {} },
    ...(syncState as Partial<SyncState> | undefined),
  };
}

async function updateSyncState(partial: Partial<SyncState>): Promise<SyncState> {
  const next = { ...(await getSyncState()), ...partial };
  await chrome.storage.local.set({ syncState: next });
  return next;
}

const isConfigured = (cfg: SyncConfig): boolean => Boolean(cfg.serverUrl && cfg.token && cfg.deviceName);

async function apiFetch<T = unknown>(
  cfg: SyncConfig,
  path: string,
  options: RequestInit = {}
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.token}`,
    ...(options.body ? { "Content-Type": "application/json" } : {}),
  };
  const res = await fetch(`${cfg.serverUrl}${path}`, { ...options, headers });
  let data: T | null = null;
  try {
    data = (await res.json()) as T;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

function createDebouncedTask(delayMs: number, task: (cfg: SyncConfig) => Promise<void>, guard?: () => boolean): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (guard?.()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      if (guard?.()) return;
      try {
        const cfg = await getConfig();
        if (!isConfigured(cfg)) return;
        await task(cfg);
        await updateSyncState({ lastSyncAt: new Date().toISOString(), lastError: null });
      } catch (err) {
        await updateSyncState({ lastError: err instanceof Error ? err.message : String(err) });
      }
    }, delayMs);
  };
}

// ---------------------------------------------------------------------------
// 1. Open Tabs Sync
// ---------------------------------------------------------------------------

async function collectOpenTabsSnapshot(): Promise<{ windows: SyncedWindow[] }> {
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
  const groupMap = new Map<number, { title: string; color: string }>();
  if (chrome.tabGroups?.query) {
    try {
      for (const g of await chrome.tabGroups.query({})) {
        groupMap.set(g.id, { title: g.title || "", color: g.color || "grey" });
      }
    } catch {
      // ignore if tabGroups unavailable
    }
  }

  const serialized: SyncedWindow[] = [];
  for (const win of windows) {
    const tabs: SyncedTab[] = [];
    for (const tab of win.tabs ?? []) {
      const url = tab.url || tab.pendingUrl || "";
      if (!url || IGNORED_URL_PREFIXES.some((p) => url.startsWith(p))) continue;
      const group = tab.groupId != null && tab.groupId !== -1 ? groupMap.get(tab.groupId) : undefined;
      tabs.push({
        title: tab.title || url,
        url,
        favIconUrl: tab.favIconUrl?.startsWith("http") ? tab.favIconUrl : "",
        pinned: Boolean(tab.pinned),
        groupTitle: group?.title ?? "",
        groupColor: group?.color ?? "",
      });
    }
    if (tabs.length > 0 && win.id != null) {
      serialized.push({ id: win.id, focused: Boolean(win.focused), tabs });
    }
  }
  return { windows: serialized };
}

async function pushTabs(cfg: SyncConfig): Promise<void> {
  const res = await apiFetch(cfg, `/api/v1/tabs/${encodeURIComponent(cfg.deviceName)}`, {
    method: "PUT",
    body: JSON.stringify(await collectOpenTabsSnapshot()),
  });
  if (!res.ok) throw new Error(`Push tabs failed (HTTP ${res.status})`);
}

async function pullTabs(cfg: SyncConfig): Promise<void> {
  const res = await apiFetch<{ devices: Record<string, DeviceTabsSnapshot> }>(cfg, "/api/v1/tabs");
  if (!res.ok) throw new Error(`Pull tabs failed (HTTP ${res.status})`);
  await updateSyncState({ remoteTabs: res.data ?? { devices: {} } });
}

// ---------------------------------------------------------------------------
// 2. Bookmarks Sync
// ---------------------------------------------------------------------------

function normalizeBookmarkNode(node: chrome.bookmarks.BookmarkTreeNode): BookmarkNode {
  if (node.url) return { type: "bookmark", title: node.title || "", url: node.url };
  return { type: "folder", title: node.title || "", children: (node.children ?? []).map(normalizeBookmarkNode) };
}

async function getLocalBookmarkTree(): Promise<BookmarkRoot[]> {
  const roots = await chrome.bookmarks.getTree();
  return (roots[0]?.children ?? []).map((folder, idx) => ({
    rootIndex: idx,
    title: folder.title || "",
    children: (folder.children ?? []).map(normalizeBookmarkNode),
  }));
}

function mergeNodeLists(baseList: BookmarkNode[], incomingList: BookmarkNode[]): BookmarkNode[] {
  const result: BookmarkNode[] = baseList.map((n) =>
    n.type === "folder" ? { ...n, children: [...n.children] } : { ...n }
  );
  const existingUrls = new Set(result.filter((n) => n.type === "bookmark").map((n) => n.url));
  const folderByTitle = new Map<string, Extract<BookmarkNode, { type: "folder" }>>();
  for (const n of result) {
    if (n.type === "folder" && !folderByTitle.has(n.title)) folderByTitle.set(n.title, n);
  }

  for (const node of incomingList) {
    if (node.type === "bookmark") {
      if (!existingUrls.has(node.url)) {
        result.push({ type: "bookmark", title: node.title, url: node.url });
        existingUrls.add(node.url);
      }
    } else {
      const match = folderByTitle.get(node.title);
      if (match) {
        match.children = mergeNodeLists(match.children, node.children);
      } else {
        const cloned: Extract<BookmarkNode, { type: "folder" }> = {
          type: "folder",
          title: node.title,
          children: mergeNodeLists([], node.children),
        };
        result.push(cloned);
        folderByTitle.set(cloned.title, cloned);
      }
    }
  }
  return result;
}

function mergeBookmarkTrees(remoteTree: BookmarkRoot[], localTree: BookmarkRoot[]): BookmarkRoot[] {
  const maxRoots = Math.max(remoteTree.length, localTree.length);
  const merged: BookmarkRoot[] = [];
  for (let i = 0; i < maxRoots; i++) {
    const r = remoteTree[i];
    const l = localTree[i];
    if (r && l) {
      merged.push({ rootIndex: i, title: r.title || l.title, children: mergeNodeLists(r.children, l.children) });
    } else if (r || l) {
      merged.push(r ?? l);
    }
  }
  return merged;
}

async function createBookmarkNodes(parentId: string, nodes: BookmarkNode[]): Promise<void> {
  for (const node of nodes) {
    if (node.type === "bookmark") {
      await chrome.bookmarks.create({ parentId, title: node.title, url: node.url });
    } else {
      const created = await chrome.bookmarks.create({ parentId, title: node.title });
      await createBookmarkNodes(created.id, node.children);
    }
  }
}

async function applyRemoteBookmarkTree(remoteTree: BookmarkRoot[]): Promise<void> {
  isApplyingRemote = true;
  try {
    const localRoots = (await chrome.bookmarks.getTree())[0]?.children ?? [];
    for (let i = 0; i < localRoots.length && i < remoteTree.length; i++) {
      for (const child of await chrome.bookmarks.getChildren(localRoots[i].id)) {
        await chrome.bookmarks.removeTree(child.id);
      }
      await createBookmarkNodes(localRoots[i].id, remoteTree[i].children ?? []);
    }
  } finally {
    setTimeout(() => {
      isApplyingRemote = false;
    }, 500);
  }
}

interface RemoteBookmarksPayload {
  revision: number;
  tree: BookmarkRoot[] | null;
}

async function pushBookmarksWithRetry(
  cfg: SyncConfig,
  tree: BookmarkRoot[],
  baseRevision: number,
  attempt = 0
): Promise<void> {
  const res = await apiFetch<{ revision?: number; current?: RemoteBookmarksPayload }>(cfg, "/api/v1/bookmarks", {
    method: "PUT",
    body: JSON.stringify({ baseRevision, device: cfg.deviceName, tree }),
  });

  if (res.ok && res.data?.revision != null) {
    await updateSyncState({ bookmarksRevision: res.data.revision, lastSyncedTreeHash: JSON.stringify(tree) });
    return;
  }
  if (res.status === 409 && res.data?.current && attempt < 3) {
    const merged = mergeBookmarkTrees(res.data.current.tree ?? [], tree);
    await applyRemoteBookmarkTree(merged);
    await pushBookmarksWithRetry(cfg, merged, res.data.current.revision, attempt + 1);
    return;
  }
  throw new Error(`Push bookmarks failed (HTTP ${res.status})`);
}

async function syncBookmarks(cfg: SyncConfig, preferPush = false): Promise<void> {
  if (bookmarkSyncInFlight) return;
  bookmarkSyncInFlight = true;
  try {
    const state = await getSyncState();
    const localTree = await getLocalBookmarkTree();
    const localHash = JSON.stringify(localTree);

    if (preferPush) {
      if (state.lastSyncedTreeHash !== localHash) {
        await pushBookmarksWithRetry(cfg, localTree, state.bookmarksRevision);
      }
      return;
    }

    const getRes = await apiFetch<RemoteBookmarksPayload>(cfg, "/api/v1/bookmarks");
    if (!getRes.ok) throw new Error(`Pull bookmarks failed (HTTP ${getRes.status})`);
    const remote = getRes.data;

    if (!remote || remote.revision === 0 || !Array.isArray(remote.tree)) {
      await pushBookmarksWithRetry(cfg, localTree, 0);
      return;
    }

    const remoteHash = JSON.stringify(remote.tree);
    if (remoteHash === localHash) {
      await updateSyncState({ bookmarksRevision: remote.revision, lastSyncedTreeHash: localHash });
      return;
    }

    if (remote.revision > state.bookmarksRevision) {
      const localChanged = state.lastSyncedTreeHash !== null && state.lastSyncedTreeHash !== localHash;
      if (localChanged || state.bookmarksRevision === 0) {
        const merged = mergeBookmarkTrees(remote.tree, localTree);
        await applyRemoteBookmarkTree(merged);
        const mergedHash = JSON.stringify(merged);
        if (mergedHash !== remoteHash) {
          await pushBookmarksWithRetry(cfg, merged, remote.revision);
        } else {
          await updateSyncState({ bookmarksRevision: remote.revision, lastSyncedTreeHash: mergedHash });
        }
      } else {
        await applyRemoteBookmarkTree(remote.tree);
        await updateSyncState({ bookmarksRevision: remote.revision, lastSyncedTreeHash: remoteHash });
      }
      return;
    }

    if (state.lastSyncedTreeHash !== localHash) {
      await pushBookmarksWithRetry(cfg, localTree, state.bookmarksRevision);
    }
  } finally {
    bookmarkSyncInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// 3. Installed Extensions Sync
// ---------------------------------------------------------------------------

async function collectInstalledExtensions(): Promise<SyncedExtension[]> {
  return (await chrome.management.getAll())
    .filter((ext) => ext.type !== "theme" && ext.id !== chrome.runtime.id)
    .map((ext) => ({
      id: ext.id,
      name: ext.name,
      version: ext.version,
      enabled: Boolean(ext.enabled),
      installType: ext.installType || "normal",
      homepageUrl: ext.homepageUrl || "",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function pushExtensions(cfg: SyncConfig): Promise<void> {
  const res = await apiFetch(cfg, `/api/v1/extensions/${encodeURIComponent(cfg.deviceName)}`, {
    method: "PUT",
    body: JSON.stringify({ extensions: await collectInstalledExtensions() }),
  });
  if (!res.ok) throw new Error(`Push extensions failed (HTTP ${res.status})`);
}

async function pullExtensions(cfg: SyncConfig): Promise<void> {
  const res = await apiFetch<{ devices: Record<string, DeviceExtensionsSnapshot> }>(cfg, "/api/v1/extensions");
  if (!res.ok) throw new Error(`Pull extensions failed (HTTP ${res.status})`);
  await updateSyncState({ remoteExtensions: res.data ?? { devices: {} } });
}

// ---------------------------------------------------------------------------
// Full Sync Orchestrator (Parallel) & Event Listeners
// ---------------------------------------------------------------------------

async function runFullSync(): Promise<{ ok: boolean; error?: string }> {
  const cfg = await getConfig();
  if (!isConfigured(cfg)) return { ok: false, error: "Not configured. Set Server URL, Token, and Device Name." };
  try {
    await Promise.all([pushTabs(cfg), syncBookmarks(cfg, false), pushExtensions(cfg)]);
    await Promise.all([pullTabs(cfg), pullExtensions(cfg)]);
    await updateSyncState({ lastSyncAt: new Date().toISOString(), lastError: null });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await updateSyncState({ lastError: msg });
    return { ok: false, error: msg };
  }
}

const scheduleTabsPush = createDebouncedTask(5000, pushTabs);
const scheduleBookmarksPush = createDebouncedTask(3000, (cfg) => syncBookmarks(cfg, true), () => isApplyingRemote);
const scheduleExtensionsPush = createDebouncedTask(2000, async (cfg) => {
  await pushExtensions(cfg);
  await pullExtensions(cfg);
});

const ensureHeartbeat = () => chrome.alarms.create(ALARM_HEARTBEAT, { periodInMinutes: 5 });
chrome.runtime.onInstalled.addListener(() => { ensureHeartbeat(); void runFullSync(); });
chrome.runtime.onStartup.addListener(() => { ensureHeartbeat(); void runFullSync(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM_HEARTBEAT) void runFullSync(); });

chrome.tabs.onCreated.addListener(scheduleTabsPush);
chrome.tabs.onRemoved.addListener(scheduleTabsPush);
chrome.tabs.onMoved.addListener(scheduleTabsPush);
chrome.tabs.onAttached.addListener(scheduleTabsPush);
chrome.tabs.onDetached.addListener(scheduleTabsPush);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.url || info.title || info.pinned !== undefined || info.status === "complete") scheduleTabsPush();
});
chrome.windows.onRemoved.addListener(scheduleTabsPush);
chrome.tabGroups?.onUpdated?.addListener(scheduleTabsPush);

chrome.bookmarks.onCreated.addListener(scheduleBookmarksPush);
chrome.bookmarks.onChanged.addListener(scheduleBookmarksPush);
chrome.bookmarks.onRemoved.addListener(scheduleBookmarksPush);
chrome.bookmarks.onMoved.addListener(scheduleBookmarksPush);

chrome.management.onInstalled.addListener(scheduleExtensionsPush);
chrome.management.onUninstalled.addListener(scheduleExtensionsPush);
chrome.management.onEnabled.addListener(scheduleExtensionsPush);
chrome.management.onDisabled.addListener(scheduleExtensionsPush);

// ---------------------------------------------------------------------------
// Popup Messaging
// ---------------------------------------------------------------------------

async function buildStateResponse(extra: Partial<PopupResponse> = {}): Promise<PopupResponse> {
  const [config, state, localExtensions] = await Promise.all([
    getConfig(),
    getSyncState(),
    collectInstalledExtensions(),
  ]);
  return { ok: true, config, state, localExtensions, ...extra };
}

chrome.runtime.onMessage.addListener((message: PopupMessage, _sender, sendResponse) => {
  (async (): Promise<PopupResponse> => {
    try {
      switch (message.type) {
        case "GET_STATE": {
          const cfg = await getConfig();
          if (isConfigured(cfg)) {
            await Promise.all([pullTabs(cfg), pullExtensions(cfg)]).catch((err) =>
              updateSyncState({ lastError: err instanceof Error ? err.message : String(err) })
            );
          }
          return buildStateResponse();
        }
        case "SAVE_CONFIG": {
          await saveConfig(message.payload);
          const syncRes = await runFullSync();
          return buildStateResponse({ ok: syncRes.ok, error: syncRes.error ?? null });
        }
        case "SYNC_NOW": {
          const syncRes = await runFullSync();
          return buildStateResponse({ ok: syncRes.ok, error: syncRes.error ?? null });
        }
        case "TEST_CONNECTION": {
          const cfg: SyncConfig = {
            serverUrl: message.payload.serverUrl.trim().replace(/\/+$/, ""),
            token: message.payload.token.trim(),
            deviceName: "",
          };
          const healthRes = await fetch(`${cfg.serverUrl}/health`);
          if (!healthRes.ok) return { ok: false, error: `Health check failed (HTTP ${healthRes.status})` };
          const authRes = await apiFetch(cfg, "/api/v1/tabs");
          if (!authRes.ok) return { ok: false, error: `Auth check failed (HTTP ${authRes.status})` };
          return { ok: true, message: "Connected & authenticated!" };
        }
        case "TOGGLE_EXTENSION": {
          await chrome.management.setEnabled(message.id, message.enabled);
          return { ok: true, localExtensions: await collectInstalledExtensions() };
        }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  })().then(sendResponse);
  return true;
});
