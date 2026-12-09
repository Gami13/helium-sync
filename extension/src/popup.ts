import type { PopupMessage, PopupResponse, SyncConfig, SyncState, SyncedExtension } from "./types";

const FALLBACK_FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#45475a"/><circle cx="8" cy="8" r="3" fill="#cdd6f4"/></svg>`
  );

let currentConfig: SyncConfig | null = null;
let currentState: SyncState | null = null;
let localExtensions: SyncedExtension[] = [];

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

type Child = Node | string | null | undefined | false;
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, unknown> | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = String(v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child != null && child !== false) {
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
  }
  return node;
}

function timeAgo(isoStr: string | null | undefined): string {
  if (!isoStr) return "never";
  const sec = Math.max(0, Math.floor((Date.now() - new Date(isoStr).getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return hr < 24 ? `${hr}h ago` : `${Math.floor(hr / 24)}d ago`;
}

const sendMsg = (msg: PopupMessage): Promise<PopupResponse> =>
  new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));

function switchTab(tabName: string): void {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll<HTMLElement>(".panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `panel-${tabName}`);
  });
}

function renderHeaderAndMeta(): void {
  const dot = $("statusDot");
  const banner = $("errorBanner");
  const configured = Boolean(currentConfig?.serverUrl && currentConfig?.token && currentConfig?.deviceName);

  $("deviceBadge").textContent = currentConfig?.deviceName || "unconfigured";
  dot.classList.remove("ok", "err", "busy");
  if (!configured) {
    dot.title = "Not configured";
  } else if (currentState?.lastError) {
    dot.classList.add("err");
    dot.title = currentState.lastError;
  } else if (currentState?.lastSyncAt) {
    dot.classList.add("ok");
    dot.title = `Synced ${timeAgo(currentState.lastSyncAt)}`;
  }

  banner.textContent = currentState?.lastError || "";
  banner.classList.toggle("hidden", !currentState?.lastError);

  $("metaLastSync").textContent = currentState?.lastSyncAt
    ? `${timeAgo(currentState.lastSyncAt)} (${new Date(currentState.lastSyncAt).toLocaleTimeString()})`
    : "Never";
  $("metaBookmarkRev").textContent = String(currentState?.bookmarksRevision ?? 0);
  $("metaStatus").textContent = !configured ? "Needs setup" : currentState?.lastError ? "Error" : "Healthy";
}

function renderTabsPanel(): void {
  const container = $("tabsContainer");
  const query = $<HTMLInputElement>("tabsSearch").value.trim().toLowerCase();
  const myDevice = currentConfig?.deviceName || "";
  const otherDevices = Object.values(currentState?.remoteTabs?.devices ?? {})
    .filter((d) => d && d.device !== myDevice)
    .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());

  container.replaceChildren();

  if (!currentConfig?.token || !currentConfig?.deviceName) {
    container.append(el("div", { class: "empty-state" }, "Configure your server URL, token, and device name in Settings to start syncing."));
    return;
  }
  if (otherDevices.length === 0) {
    container.append(el("div", { class: "empty-state" }, "No other devices have synced open tabs yet. Load Helium Sync on your other PC to see its tabs here."));
    return;
  }

  for (const dev of otherDevices) {
    const windows = (dev.windows ?? [])
      .map((w, idx) => ({
        index: idx + 1,
        tabs: (w.tabs ?? []).filter(
          (t) =>
            !query ||
            t.title.toLowerCase().includes(query) ||
            t.url.toLowerCase().includes(query) ||
            t.groupTitle.toLowerCase().includes(query)
        ),
      }))
      .filter((w) => w.tabs.length > 0);

    const totalTabs = windows.reduce((sum, w) => sum + w.tabs.length, 0);
    if (query && totalTabs === 0) continue;

    const body = el("div", { class: "device-body" });
    const header = el(
      "div",
      {
        class: "device-header",
        onClick: (e: MouseEvent) => {
          if (!(e.target as HTMLElement).closest("button")) body.classList.toggle("hidden");
        },
      },
      el(
        "div",
        { class: "device-info" },
        el("span", { class: "device-name" }, dev.device),
        el("span", { class: "device-sub" }, `synced ${timeAgo(dev.updatedAt)} · ${totalTabs} tab${totalTabs === 1 ? "" : "s"}`)
      ),
      el(
        "div",
        { class: "device-actions" },
        el(
          "button",
          {
            class: "btn-secondary btn-sm",
            onClick: () => {
              const urls = windows.flatMap((w) => w.tabs.map((t) => t.url)).filter(Boolean);
              if (urls.length > 0) void chrome.windows.create({ url: urls });
            },
          },
          "Open all"
        )
      )
    );

    for (const win of windows) {
      const winEl = el("div", { class: "window-section" });
      if (windows.length > 1) {
        winEl.append(
          el(
            "div",
            { class: "window-header" },
            el("span", null, `Window ${win.index} (${win.tabs.length})`),
            el(
              "button",
              {
                class: "btn-secondary btn-sm",
                onClick: () => {
                  const urls = win.tabs.map((t) => t.url).filter(Boolean);
                  if (urls.length > 0) void chrome.windows.create({ url: urls });
                },
              },
              "Open window"
            )
          )
        );
      }

      for (const tab of win.tabs) {
        const img = el("img", { class: "tab-favicon", src: tab.favIconUrl || FALLBACK_FAVICON });
        img.onerror = () => { img.src = FALLBACK_FAVICON; };

        winEl.append(
          el(
            "div",
            { class: "tab-row", title: tab.url, onClick: () => void chrome.tabs.create({ url: tab.url }) },
            img,
            el(
              "div",
              { class: "tab-meta" },
              el("div", { class: "tab-title" }, tab.title || tab.url),
              el("div", { class: "tab-url" }, tab.url)
            ),
            tab.pinned && el("span", { class: "pill pill-pin" }, "Pinned"),
            tab.groupTitle && el("span", { class: "pill pill-group" }, tab.groupTitle)
          )
        );
      }
      body.append(winEl);
    }

    container.append(el("div", { class: "device-card" }, header, body));
  }

  if (container.children.length === 0) {
    container.append(el("div", { class: "empty-state" }, `No tabs match "${query}".`));
  }
}

function renderExtensionsPanel(): void {
  const container = $("extensionsContainer");
  const myDevice = currentConfig?.deviceName || "";
  const otherDevices = Object.values(currentState?.remoteExtensions?.devices ?? {}).filter((d) => d && d.device !== myDevice);

  container.replaceChildren();

  if (!currentConfig?.token || !currentConfig?.deviceName) {
    container.append(el("div", { class: "empty-state" }, "Configure Helium Sync in Settings to compare extensions across devices."));
    return;
  }
  if (otherDevices.length === 0) {
    container.append(el("div", { class: "empty-state" }, `No other devices have synced yet. Local extensions tracked: ${localExtensions.length}.`));
    return;
  }

  const localMap = new Map(localExtensions.map((e) => [e.id, e]));
  const missing = new Map<string, SyncedExtension & { devices: string[] }>();
  const mismatches = new Map<string, { local: SyncedExtension; remoteEnabled: boolean; devices: string[] }>();

  for (const dev of otherDevices) {
    for (const ext of dev.extensions ?? []) {
      const local = localMap.get(ext.id);
      if (!local) {
        const entry = missing.get(ext.id);
        if (entry) entry.devices.push(dev.device);
        else missing.set(ext.id, { ...ext, devices: [dev.device] });
      } else if (local.enabled !== ext.enabled) {
        const entry = mismatches.get(ext.id);
        if (entry) entry.devices.push(dev.device);
        else mismatches.set(ext.id, { local, remoteEnabled: ext.enabled, devices: [dev.device] });
      }
    }
  }

  if (missing.size === 0 && mismatches.size === 0) {
    container.append(
      el("div", { class: "empty-state" }, el("span", { class: "pill pill-synced" }, "In Sync"), ` All ${localExtensions.length} extensions match your other device(s)!`)
    );
    return;
  }

  if (missing.size > 0) {
    container.append(el("div", { class: "section-heading" }, `Missing Locally (${missing.size})`));
    for (const ext of missing.values()) {
      container.append(
        el(
          "div",
          { class: "ext-row" },
          el(
            "div",
            { class: "ext-info" },
            el("div", { class: "ext-name" }, ext.name),
            el("div", { class: "ext-sub" }, `On ${ext.devices.join(", ")} · v${ext.version}`)
          ),
          el(
            "button",
            {
              class: "btn-primary btn-sm",
              onClick: () => void chrome.tabs.create({ url: `https://chromewebstore.google.com/detail/${encodeURIComponent(ext.id)}` }),
            },
            "Install"
          )
        )
      );
    }
  }

  if (mismatches.size > 0) {
    container.append(el("div", { class: "section-heading" }, `Enabled / Disabled Mismatches (${mismatches.size})`));
    for (const item of mismatches.values()) {
      container.append(
        el(
          "div",
          { class: "ext-row" },
          el(
            "div",
            { class: "ext-info" },
            el("div", { class: "ext-name" }, item.local.name),
            el("div", { class: "ext-sub" }, `${item.local.enabled ? "Enabled" : "Disabled"} locally · ${item.remoteEnabled ? "enabled" : "disabled"} on ${item.devices.join(", ")}`)
          ),
          el(
            "button",
            {
              class: "btn-secondary btn-sm",
              onClick: async () => {
                const res = await sendMsg({ type: "TOGGLE_EXTENSION", id: item.local.id, enabled: item.remoteEnabled });
                if (res.ok && res.localExtensions) {
                  localExtensions = res.localExtensions;
                  renderExtensionsPanel();
                }
              },
            },
            item.remoteEnabled ? "Enable" : "Disable"
          )
        )
      );
    }
  }
}

function applyResponse(res: PopupResponse | undefined, populateForm = false): void {
  if (!res) return;
  if (res.config) currentConfig = res.config;
  if (res.state) currentState = res.state;
  if (res.localExtensions) localExtensions = res.localExtensions;
  renderHeaderAndMeta();
  renderTabsPanel();
  renderExtensionsPanel();
  if (populateForm) {
    $<HTMLInputElement>("serverUrl").value = currentConfig?.serverUrl || "https://sync.gami.ovh";
    $<HTMLInputElement>("token").value = currentConfig?.token || "";
    $<HTMLInputElement>("deviceName").value = currentConfig?.deviceName || "";
  }
}

function showFeedback(text: string, isOk: boolean): void {
  const box = $("settingsFeedback");
  box.textContent = text;
  box.className = `feedback ${isOk ? "ok" : "err"}`;
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab || "tabs"));
  });

  $("tabsSearch").addEventListener("input", renderTabsPanel);

  $("toggleTokenBtn").addEventListener("click", () => {
    const input = $<HTMLInputElement>("token");
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    $("toggleTokenBtn").textContent = showing ? "Show" : "Hide";
  });

  $("syncNowBtn").addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("syncNowBtn");
    btn.disabled = true;
    btn.classList.add("spinning");
    $("statusDot").classList.add("busy");
    try {
      applyResponse(await sendMsg({ type: "SYNC_NOW" }));
    } finally {
      btn.disabled = false;
      btn.classList.remove("spinning");
    }
  });

  $("testBtn").addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("testBtn");
    btn.disabled = true;
    try {
      const res = await sendMsg({
        type: "TEST_CONNECTION",
        payload: { serverUrl: $<HTMLInputElement>("serverUrl").value, token: $<HTMLInputElement>("token").value },
      });
      showFeedback(res.ok ? res.message || "Connected!" : res.error || "Connection failed", res.ok);
    } finally {
      btn.disabled = false;
    }
  });

  $("settingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $<HTMLButtonElement>("saveBtn");
    btn.disabled = true;
    try {
      const res = await sendMsg({
        type: "SAVE_CONFIG",
        payload: {
          serverUrl: $<HTMLInputElement>("serverUrl").value,
          token: $<HTMLInputElement>("token").value,
          deviceName: $<HTMLInputElement>("deviceName").value,
        },
      });
      applyResponse(res);
      showFeedback(res.ok ? "Saved and synced successfully!" : res.error || "Saved, but sync failed.", res.ok);
    } finally {
      btn.disabled = false;
    }
  });

  void sendMsg({ type: "GET_STATE" }).then((res) => {
    applyResponse(res, true);
    if (!currentConfig?.token || !currentConfig?.deviceName) switchTab("settings");
  });
});
