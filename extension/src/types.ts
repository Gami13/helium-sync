export interface SyncConfig {
  serverUrl: string;
  token: string;
  deviceName: string;
}

export interface SyncedTab {
  title: string;
  url: string;
  favIconUrl: string;
  pinned: boolean;
  groupTitle: string;
  groupColor: string;
}

export interface SyncedWindow {
  id: number;
  focused: boolean;
  tabs: SyncedTab[];
}

export interface DeviceTabsSnapshot {
  device: string;
  updatedAt: string;
  windows: SyncedWindow[];
}

export interface SyncedExtension {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  installType: string;
  homepageUrl: string;
}

export interface DeviceExtensionsSnapshot {
  device: string;
  updatedAt: string;
  extensions: SyncedExtension[];
}

export type BookmarkNode =
  | { type: "bookmark"; title: string; url: string }
  | { type: "folder"; title: string; children: BookmarkNode[] };

export interface BookmarkRoot {
  rootIndex: number;
  title: string;
  children: BookmarkNode[];
}

export interface SyncState {
  lastSyncAt: string | null;
  lastError: string | null;
  bookmarksRevision: number;
  lastSyncedTreeHash: string | null;
  remoteTabs: { devices: Record<string, DeviceTabsSnapshot> };
  remoteExtensions: { devices: Record<string, DeviceExtensionsSnapshot> };
}

export type PopupMessage =
  | { type: "GET_STATE" }
  | { type: "SYNC_NOW" }
  | { type: "SAVE_CONFIG"; payload: Partial<SyncConfig> }
  | { type: "TEST_CONNECTION"; payload: { serverUrl: string; token: string } }
  | { type: "TOGGLE_EXTENSION"; id: string; enabled: boolean };

export interface PopupResponse {
  ok: boolean;
  error?: string | null;
  message?: string;
  config?: SyncConfig;
  state?: SyncState;
  localExtensions?: SyncedExtension[];
}
