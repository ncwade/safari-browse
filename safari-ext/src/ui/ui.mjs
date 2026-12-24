// Popup & options UI controller for Safari Browse WebExtension.

import { UI_MSG_TAG, getBrowser, hasBrowser, isShareableTabUrl } from "../shared/protocol.mjs";

const STATUS_LABELS = {
  connected: "Connected",
  connecting: "Connecting…",
  offline: "Relay offline",
};

export function hostnameLabel(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.host.replace(/^www\./, "");
    }
    return rawUrl.length > 44 ? `${rawUrl.slice(0, 44)}…` : rawUrl;
  } catch {
    return rawUrl;
  }
}

export function buildTabAuthorizationMessage(activeTab) {
  if (!activeTab || typeof activeTab.id !== "number" || !Number.isInteger(activeTab.id) || activeTab.id < 0) {
    return null;
  }
  return {
    [UI_MSG_TAG]: "setTabAuthorization",
    tabId: activeTab.id,
    authorized: !Boolean(activeTab.authorized),
  };
}

export function formatDiagnostics(data) {
  if (!data) return "";
  const lines = [
    `status: ${data.status || "offline"}`,
    `profileId: ${data.profileId || data.activeProfile?.id || "unknown"}`,
    `profileName: ${data.profileName || data.activeProfile?.name || "unknown"}`,
    `helpersVersion: ${data.helpersVersion || "unknown"}`,
    `capabilities: ${Array.isArray(data.capabilities) ? data.capabilities.join(", ") : "none"}`,
    `eventSeq: ${typeof data.eventSeq === "number" ? data.eventSeq : 0}`,
    `inFlightRpcs: ${typeof data.inFlightRpcs === "number" ? data.inFlightRpcs : 0}`,
    `reconnectCount: ${typeof data.reconnectCount === "number" ? data.reconnectCount : 0}`,
  ];
  if (data.activeTab?.siteAccess) {
    const sa = data.activeTab.siteAccess;
    lines.push(`siteAccess(${sa.domain || "n/a"}): ${sa.reason || String(sa.granted)}`);
  }
  if (data.lastError) {
    lines.push(`lastError: ${data.lastError}`);
  }
  return lines.join("\n");
}

function renderTabsList(tabsList, tabs, onRefresh) {
  const b = getBrowser();
  tabsList.textContent = "";
  for (const tab of tabs) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    info.className = "tab-info";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = tab.title || "(untitled)";
    const host = document.createElement("span");
    host.className = "host";
    host.textContent = `${hostnameLabel(tab.url)} · ${tab.source === "lent" ? "Shared" : "Agent"}`;
    info.append(title, host);
    info.addEventListener("click", () => {
      b.runtime.sendMessage({ [UI_MSG_TAG]: "focusTab", tabId: tab.id }).catch(() => {});
    });

    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.className = "btn small";
    revokeBtn.textContent = tab.source === "lent" ? "Release" : "Stop";
    revokeBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      revokeBtn.disabled = true;
      await b.runtime.sendMessage({ [UI_MSG_TAG]: "revokeTab", tabId: tab.id }).catch(() => {});
      await onRefresh();
    });
    li.append(info, revokeBtn);
    tabsList.appendChild(li);
  }
}

function bootstrapUi() {
  const b = getBrowser();
  const isPopup = document.body.classList.contains("popup");
  const dot = document.getElementById("dot");
  const statusLabel = document.getElementById("status-label");
  const statusSub = document.getElementById("status-sub");
  const statusError = document.getElementById("status-error");
  const versionEl = document.getElementById("version");
  const settingsBtn = document.getElementById("settings-btn");
  const reconnectBtn = document.getElementById("reconnect-btn");

  const profileSelect = document.getElementById("profile-select");
  const profileMeta = document.getElementById("profile-meta");
  const profileRenameForm = document.getElementById("profile-rename-form");
  const profileNameInput = document.getElementById("profile-name-input");
  const profileNewBtn = document.getElementById("profile-new-btn");

  const currentTabTitle = document.getElementById("current-tab-title");
  const currentTabHost = document.getElementById("current-tab-host");
  const currentTabPill = document.getElementById("current-tab-pill");
  const currentTabHint = document.getElementById("current-tab-hint");
  const sitePermHint = document.getElementById("site-permission-hint");
  const lendBtn = document.getElementById("lend-btn");

  const allowCaptureToggle = document.getElementById("allow-capture-toggle");
  const diagnosticsEl = document.getElementById("diagnostics");
  const tabsList = document.getElementById("tabs");
  const tabsEmpty = document.getElementById("tabs-empty");
  const tabCount = document.getElementById("tab-count");

  let displayedActiveTab = null;
  let activeProfileId = null;

  function render(data) {
    if (!data) return;
    const status = data.status || "offline";
    if (dot) dot.className = `dot ${status}`;
    if (statusLabel) statusLabel.textContent = STATUS_LABELS[status] || status;
    if (versionEl) versionEl.textContent = data.version ? `v${data.version}` : "";
    if (statusSub) {
      const caps = Array.isArray(data.capabilities) ? data.capabilities.join(", ") : "";
      statusSub.textContent = [data.browserName || data.profileName, caps].filter(Boolean).join(" · ");
    }
    if (statusError) {
      if (data.lastError) {
        statusError.textContent = data.lastError;
        statusError.hidden = false;
      } else {
        statusError.hidden = true;
      }
    }

    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    activeProfileId = data.activeProfile?.id || data.profileId || null;
    if (profileSelect) {
      const currentKey = profiles.map((p) => `${p.id}:${p.name}`).join("|");
      if (profileSelect.dataset.sig !== currentKey) {
        profileSelect.dataset.sig = currentKey;
        profileSelect.textContent = "";
        for (const p of profiles) {
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = p.name;
          profileSelect.appendChild(opt);
        }
      }
      if (activeProfileId) profileSelect.value = activeProfileId;
    }
    if (profileNameInput && document.activeElement !== profileNameInput && data.activeProfile?.name) {
      profileNameInput.value = data.activeProfile.name;
    }
    if (profileMeta && data.activeProfile) {
      profileMeta.textContent = `id: ${data.activeProfile.id} · slug: ${data.activeProfile.slug}`;
    }

    if (allowCaptureToggle) {
      allowCaptureToggle.checked = Boolean(data.settings?.allowVisibleCapture);
    }

    const active = data.activeTab;
    displayedActiveTab =
      active && typeof active.id === "number"
        ? { id: active.id, authorized: Boolean(active.authorized) }
        : null;
    const shareable =
      typeof active?.shareable === "boolean" ? active.shareable : isShareableTabUrl(active?.url);
    const authorized = Boolean(active?.authorized);

    if (currentTabTitle) currentTabTitle.textContent = active?.title || "No active tab";
    if (currentTabHost) currentTabHost.textContent = hostnameLabel(active?.url);
    if (currentTabPill) currentTabPill.hidden = !authorized;
    if (currentTabHint) currentTabHint.hidden = !active || authorized || shareable;
    if (sitePermHint) {
      if (active?.siteAccess?.granted === false && active.siteAccess.hint) {
        sitePermHint.textContent = active.siteAccess.hint;
        sitePermHint.hidden = false;
      } else {
        sitePermHint.hidden = true;
      }
    }
    if (lendBtn) {
      lendBtn.textContent = authorized ? "Stop sharing" : "Share this tab";
      lendBtn.disabled = !active || (!authorized && !shareable) || status !== "connected";
      lendBtn.className = authorized ? "btn active-share full" : "btn primary full";
    }

    const tabs = Array.isArray(data.tabs) ? data.tabs : [];
    if (tabCount) tabCount.textContent = String(tabs.length);
    if (tabsEmpty) tabsEmpty.hidden = tabs.length > 0;
    if (tabsList) renderTabsList(tabsList, tabs, refresh);

    if (diagnosticsEl) {
      diagnosticsEl.textContent = formatDiagnostics(data);
    }
  }

  async function refresh() {
    try {
      const data = await b.runtime.sendMessage({ [UI_MSG_TAG]: "getStatus" });
      render(data);
    } catch {}
  }

  settingsBtn?.addEventListener("click", () => {
    if (typeof b.runtime.openOptionsPage === "function") {
      b.runtime.openOptionsPage().catch(() => {});
    } else {
      b.tabs.create({ url: b.runtime.getURL("options.html"), active: true }).catch(() => {});
    }
    if (isPopup && typeof window !== "undefined") window.close();
  });

  reconnectBtn?.addEventListener("click", async () => {
    await b.runtime.sendMessage({ [UI_MSG_TAG]: "reconnect" }).catch(() => {});
    setTimeout(() => void refresh(), 200);
  });

  profileSelect?.addEventListener("change", async () => {
    await b.runtime
      .sendMessage({ [UI_MSG_TAG]: "selectProfile", profileId: profileSelect.value })
      .catch(() => {});
    await refresh();
  });

  profileRenameForm?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = profileNameInput?.value.trim();
    if (!name || !activeProfileId) return;
    await b.runtime
      .sendMessage({ [UI_MSG_TAG]: "renameProfile", profileId: activeProfileId, name })
      .catch(() => {});
    await refresh();
  });

  profileNewBtn?.addEventListener("click", async () => {
    const name = profileNameInput?.value.trim() || `Safari ${Date.now().toString(36).slice(-3)}`;
    await b.runtime.sendMessage({ [UI_MSG_TAG]: "createProfile", name }).catch(() => {});
    await refresh();
  });

  allowCaptureToggle?.addEventListener("change", async () => {
    await b.runtime
      .sendMessage({
        [UI_MSG_TAG]: "updateSettings",
        settings: { allowVisibleCapture: allowCaptureToggle.checked },
      })
      .catch(() => {});
    await refresh();
  });

  lendBtn?.addEventListener("click", async () => {
    const req = buildTabAuthorizationMessage(displayedActiveTab);
    if (!req) return;
    lendBtn.disabled = true;
    try {
      const res = await b.runtime.sendMessage(req);
      if (res && !res.ok && res.error && statusError) {
        statusError.textContent = res.error;
        statusError.hidden = false;
      }
      await refresh();
    } finally {
      lendBtn.disabled = false;
    }
  });

  void refresh();
  setInterval(() => void refresh(), 1500);
}

if (typeof document !== "undefined" && hasBrowser()) {
  bootstrapUi();
}
