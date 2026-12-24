// Background entrypoint for Safari Browse MV2 WebExtension.

import { NATIVE_APP_ID, UI_MSG_TAG, errorMessage, getBrowser, hasBrowser, isShareableTabUrl } from "../shared/protocol.mjs";
import { createBackgroundController, detectCapabilities, setTabAuthorization } from "./controller.mjs";
import { createNativeRelayClient } from "./native-client.mjs";
import { createNetworkManager } from "./network.mjs";
import { checkSiteAccess } from "./permissions.mjs";
import { createProfileManager } from "./profiles.mjs";

async function listAuthorizedTabs(net, b) {
  const tabs = [];
  for (const [tabId, grant] of net.authorizedTabs.entries()) {
    try {
      const t = await b.tabs.get(tabId);
      if (typeof t.id === "number") {
        tabs.push({
          id: t.id,
          title: t.title || "(untitled)",
          url: t.url || "",
          active: Boolean(t.active),
          source: grant.source,
        });
      }
    } catch {
      net.revokeTab(tabId, false);
    }
  }
  return tabs;
}

async function getActiveTabSummary(net, b) {
  try {
    const activeTabs = await b.tabs.query({ active: true, currentWindow: true });
    const tab = activeTabs && activeTabs[0];
    if (!tab || typeof tab.id !== "number") return null;
    const grant = net.getTabGrant(tab.id);
    const url = tab.url || "";
    const siteAccess = await checkSiteAccess(b, url);
    return {
      id: tab.id,
      title: tab.title || "(untitled)",
      url,
      authorized: Boolean(grant),
      source: grant?.source ?? null,
      shareable: isShareableTabUrl(url),
      siteAccess,
    };
  } catch {
    return null;
  }
}

function updateBadge(b, net, relay) {
  const ba = b && b.browserAction;
  if (!ba) return;
  const connected = relay.isConnected();
  const count = net.authorizedTabs.size;
  const text = count > 0 ? String(count) : connected ? "" : "!";
  try {
    ba.setBadgeText?.({ text });
    ba.setBadgeBackgroundColor?.({
      color: count > 0 ? "#2563eb" : connected ? "#16a34a" : "#dc2626",
    });
  } catch {}
}

if (hasBrowser() && getBrowser().tabs) {
  const b = getBrowser();
  const profiles = createProfileManager(b.storage, {
    getNativeProfileKey: async () => {
      if (!b.runtime || typeof b.runtime.sendNativeMessage !== "function") return null;
      const res = await b.runtime.sendNativeMessage(NATIVE_APP_ID, { type: "getProfileKey" });
      return res && typeof res === "object" && typeof res.nativeProfileKey === "string"
        ? res.nativeProfileKey
        : null;
    },
  });
  let relayRef = null;
  const net = createNetworkManager({
    browser: b,
    onBadgeChange: () => relayRef && updateBadge(b, net, relayRef),
  });
  const relay = createNativeRelayClient({
    browser: b,
    getProfile: () => profiles.getActive(),
    getCapabilities: () => detectCapabilities(b),
    onConnectionReset: () => net.clearAll(),
  });
  relayRef = relay;
  const controller = createBackgroundController(net, {
    browser: b,
    getSettings: () => profiles.getSettings(),
    onBadgeUpdate: () => updateBadge(b, net, relay),
  });

  const extOrigin = typeof b.runtime.getURL === "function" ? b.runtime.getURL("") : "";

  b.runtime.onMessage.addListener((msg, sender) => {
    if (
      !sender ||
      sender.id !== b.runtime.id ||
      !extOrigin ||
      typeof sender.url !== "string" ||
      !sender.url.startsWith(extOrigin)
    ) {
      return undefined;
    }
    if (!msg || typeof msg !== "object" || typeof msg[UI_MSG_TAG] !== "string") return undefined;
    const action = msg[UI_MSG_TAG];

    switch (action) {
      case "getStatus":
        return Promise.all([
          profiles.init(),
          profiles.listProfiles(),
          profiles.getSettings(),
          listAuthorizedTabs(net, b),
          getActiveTabSummary(net, b),
        ]).then(([activeProfile, profileList, settings, tabs, activeTab]) => ({
          ...relay.getStatus(),
          version: b.runtime.getManifest?.().version || "0.1.0",
          activeProfile,
          profiles: profileList,
          settings,
          tabs,
          activeTab,
        }));

      case "reconnect":
        relay.reconnect();
        return Promise.resolve({ ok: true });

      case "selectProfile":
        return profiles
          .selectProfile(String(msg.profileId || ""), msg.profileName)
          .then((profile) => {
            relay.reconnect();
            return { ok: true, profile };
          })
          .catch((err) => ({ ok: false, error: errorMessage(err) }));

      case "createProfile":
        return profiles
          .createProfile(msg.name)
          .then((profile) => profiles.selectProfile(profile.id))
          .then((profile) => {
            relay.reconnect();
            return { ok: true, profile };
          })
          .catch((err) => ({ ok: false, error: errorMessage(err) }));

      case "renameProfile":
        return profiles
          .renameProfile(String(msg.profileId || profiles.getActive().id), msg.name)
          .then((profile) => {
            relay.reconnect();
            return { ok: true, profile };
          })
          .catch((err) => ({ ok: false, error: errorMessage(err) }));

      case "updateSettings":
        return profiles
          .updateSettings(msg.settings || {})
          .then((settings) => ({ ok: true, settings }))
          .catch((err) => ({ ok: false, error: errorMessage(err) }));

      case "setTabAuthorization":
        return setTabAuthorization(
          {
            net,
            isConnected: () => relay.isConnected(),
            emit: relay.emit,
            getTab: (id) => b.tabs.get(id),
          },
          { tabId: msg.tabId, authorized: msg.authorized },
        );

      case "revokeTab":
        if (typeof msg.tabId !== "number") return Promise.resolve({ ok: false });
        net.revokeTab(msg.tabId, true, "unshared");
        return Promise.resolve({ ok: true });

      case "focusTab":
        if (typeof msg.tabId !== "number" || !net.isAuthorized(msg.tabId)) {
          return Promise.resolve({ ok: false });
        }
        return b.tabs
          .update(msg.tabId, { active: true })
          .then((tab) =>
            tab && typeof tab.windowId === "number"
              ? b.windows?.update?.(tab.windowId, { focused: true })
              : undefined,
          )
          .then(() => ({ ok: true }))
          .catch(() => ({ ok: false }));

      default:
        return undefined;
    }
  });

  b.tabs?.onActivated?.addListener(() => updateBadge(b, net, relay));
  b.windows?.onFocusChanged?.addListener(() => updateBadge(b, net, relay));

  void profiles.init().then(() => {
    net.attachListeners(relay.emit);
    relay.start(controller.handleRpc);
    updateBadge(b, net, relay);
  });
}
