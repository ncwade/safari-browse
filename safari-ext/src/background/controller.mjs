// Background RPC controller for Safari Browse WebExtension.
// Enforces tab ownership grants, Safari per-site permission diagnostics, opt-in active-tab screenshots
// with post-capture race protection, feature-detected capabilities, and docToken checks.

import {
  decodeNetworkCaptureParams,
  errorMessage,
  getBrowser,
  isClosedTabError,
  isShareableTabUrl,
  rpcError,
} from "../shared/protocol.mjs";
import { createContentBridge } from "./content-bridge.mjs";
import { handleEvalMain } from "./eval-main.mjs";

function requireTabIdNumber(raw) {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw rpcError("protocol", "missing or invalid tabId");
  }
  return raw;
}

export function detectCapabilities(browserObj) {
  const b = browserObj ?? getBrowser();
  const caps = ["upload"];
  if (b && b.scripting && typeof b.scripting.executeScript === "function") {
    caps.unshift("evalMain");
  }
  if (b && b.webRequest && b.webRequest.onBeforeRequest) {
    caps.push("webRequest");
  }
  if (b && b.tabs && typeof b.tabs.captureVisibleTab === "function") {
    caps.push("visibleCapture");
  }
  return caps;
}

export async function setTabAuthorization(deps, request) {
  if (typeof request.tabId !== "number" || !Number.isInteger(request.tabId) || request.tabId < 0) {
    return { ok: false, error: "Invalid tab ID" };
  }
  if (typeof request.authorized !== "boolean") {
    return { ok: false, error: "Explicit desired authorization is required" };
  }
  const tabId = request.tabId;

  if (!request.authorized) {
    if (deps.net.isAuthorized(tabId)) deps.net.revokeTab(tabId, true, "unshared");
    return { ok: true, tabId, authorized: false };
  }

  if (!deps.isConnected()) return { ok: false, error: "Relay is not connected" };
  try {
    const tab = await deps.getTab(tabId);
    if (!deps.isConnected()) return { ok: false, error: "Relay disconnected" };
    if (!tab || tab.id !== tabId) return { ok: false, error: "Tab is no longer open" };
    if (deps.net.isAuthorized(tabId)) return { ok: true, tabId, authorized: true };
    if (!isShareableTabUrl(tab.url)) {
      return { ok: false, error: "Only http:// and https:// tabs can be shared with agents" };
    }
    deps.net.grantTab(tabId, "lent");
    deps.emit("tab.lent", {
      tabId,
      openerTabId: null,
      windowId: tab.windowId ?? null,
      url: tab.url || "about:blank",
      title: tab.title || "",
      lent: true,
    });
    return { ok: true, tabId, authorized: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export function createBackgroundController(net, opts = {}) {
  const resolveBrowser = () => opts.browser ?? getBrowser();
  const getSettings = typeof opts.getSettings === "function"
    ? opts.getSettings
    : async () => ({ allowVisibleCapture: false });
  const onBadgeUpdate = typeof opts.onBadgeUpdate === "function" ? opts.onBadgeUpdate : () => {};
  const bridge = createContentBridge(resolveBrowser);

  function requireGrant(raw, isCurrent) {
    if (!isCurrent()) throw rpcError("disconnected", "connection closed");
    const tabId = requireTabIdNumber(raw);
    const grant = net.getTabGrant(tabId);
    if (!grant) {
      throw rpcError("refused", `tab ${tabId} is not authorized for this connection`);
    }
    return { tabId, grant };
  }

  function assertGrantStillValid(tabId, grant, isCurrent, action) {
    if (!isCurrent()) throw rpcError("disconnected", `connection closed before ${action}`);
    if (!net.hasExactGrant(tabId, grant)) {
      throw rpcError("refused", `tab ${tabId} authorization revoked before ${action}`);
    }
  }

  function navTimeoutOf(params) {
    return typeof params.timeoutMs === "number"
      ? params.timeoutMs
      : typeof params.timeout === "number"
        ? params.timeout
        : 10000;
  }

  function waitUntilOf(params) {
    return typeof params.waitUntil === "string" ? params.waitUntil.toLowerCase() : "load";
  }

  async function maybeWaitNetworkIdle(tabId, waitUntil, timeoutMs, revalidate) {
    if (waitUntil !== "networkidle") return;
    const ms = Math.max(50, Math.min(timeoutMs, 30000));
    try {
      await bridge.ensureContentAndSend(
        tabId,
        0,
        "wait_for",
        { state: "networkidle", timeoutMs: ms },
        revalidate,
      );
    } catch (err) {
      if (err && typeof err === "object" && (err.code === "disconnected" || err.code === "refused")) {
        throw err;
      }
    }
  }

  async function navigateAndWait(tabId, revalidate, opts, act) {
    const b = resolveBrowser();
    const waitUntil = waitUntilOf(opts);
    const timeoutMs = navTimeoutOf(opts);
    const start = Date.now();
    const beforeTab = opts.beforeTab !== undefined ? opts.beforeTab : await b.tabs.get(tabId).catch(() => null);
    const beforeUrl = beforeTab?.url || "";
    const waiter =
      waitUntil !== "none"
        ? bridge.armTabLoad(tabId, {
            waitUntil,
            timeoutMs,
            beforeUrl,
            ...(opts.targetUrl ? { targetUrl: opts.targetUrl } : {}),
            ...(opts.crossDoc ? { crossDoc: true } : {}),
            expectFresh: true,
          })
        : null;
    try {
      const shouldWait = await act({ beforeTab, beforeUrl });
      if (shouldWait !== false && waiter) {
        await waiter.wait();
        const remaining = Math.max(50, timeoutMs - (Date.now() - start));
        await maybeWaitNetworkIdle(tabId, waitUntil, remaining, revalidate);
      }
      const latest = await b.tabs.get(tabId).catch(() => beforeTab);
      return {
        ok: shouldWait !== false,
        before: beforeUrl,
        url: latest?.url || opts.fallbackUrl || beforeUrl,
        title: latest?.title || beforeTab?.title || "",
      };
    } finally {
      if (waiter) waiter.cancel();
    }
  }

  async function traverseStep(tabId, direction, revalidate, opts = {}) {
    const b = resolveBrowser();
    const fn = direction < 0 ? b.tabs.goBack : b.tabs.goForward;
    if (typeof fn !== "function") return null;
    revalidate();
    const beforeTab = await b.tabs.get(tabId).catch(() => null);
    const before = beforeTab?.url || "";
    revalidate();
    let navigated = false;
    let resolveNav;
    const navSeen = new Promise((r) => {
      resolveNav = r;
    });
    const onNav = (d) => {
      if (d && d.tabId === tabId && d.frameId === 0) {
        navigated = true;
        resolveNav(true);
      }
    };
    const sources = [
      b.webNavigation?.onBeforeNavigate,
      b.webNavigation?.onCommitted,
      b.webNavigation?.onHistoryStateUpdated,
      b.webNavigation?.onReferenceFragmentUpdated,
    ].filter(Boolean);
    for (const s of sources) s.addListener(onNav);
    try {
      return await navigateAndWait(tabId, revalidate, { ...opts, beforeTab }, async () => {
        revalidate();
        await fn.call(b.tabs, tabId);
        if (!navigated) await Promise.race([navSeen, new Promise((r) => setTimeout(r, 150))]);
        if (!navigated) {
          revalidate();
          const afterTab = await b.tabs.get(tabId).catch(() => null);
          if (!afterTab) {
            throw rpcError("not_found", `tab ${tabId} was closed during history navigation`);
          }
          navigated = (afterTab.url || "") !== before;
        }
        return navigated;
      });
    } catch (err) {
      if (err && typeof err === "object" && "code" in err) throw err;
      return { ok: false, before, url: before, title: beforeTab?.title || "" };
    } finally {
      for (const s of sources) s.removeListener(onNav);
    }
  }

  async function handleScreenshot(params, isCurrent) {
    const b = resolveBrowser();
    const { tabId, grant } = requireGrant(params.tabId, isCurrent);
    const settings = await getSettings();
    if (settings.allowVisibleCapture !== true) {
      throw rpcError(
        "refused",
        "Safari only supports active-tab screenshots via captureVisibleTab, and \"Allow active-tab screenshots\" is disabled in the Safari Browse extension settings. Enable it in the extension popup or options page.",
      );
    }
    if (typeof b.tabs.captureVisibleTab !== "function") {
      throw rpcError("unsupported", "visible tab screenshot (browser.tabs.captureVisibleTab unavailable)");
    }
    let tab = await b.tabs.get(tabId).catch((err) => {
      throw rpcError(isClosedTabError(err) ? "closed" : "protocol", errorMessage(err));
    });
    assertGrantStillValid(tabId, grant, isCurrent, "tabs.screenshot");

    let didFocus = false;
    if (!tab.active) {
      if (params.focusTab !== true) {
        throw rpcError(
          "refused",
          `tab ${tabId} is not active. Safari cannot capture background tabs; bring it to front or pass focusTab: true explicitly.`,
        );
      }
      if (typeof tab.windowId === "number" && b.windows?.update) {
        await b.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      await b.tabs.update(tabId, { active: true });
      tab = await b.tabs.get(tabId);
      didFocus = true;
      assertGrantStillValid(tabId, grant, isCurrent, "tabs.screenshot focus");
      if (!tab.active) {
        throw rpcError("refused", `tab ${tabId} could not be activated for screenshot`);
      }
    }

    const format = params.format === "jpeg" ? "jpeg" : "png";
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/png";
    const captureOpts = { format };
    if (format === "jpeg" && typeof params.quality === "number") {
      captureOpts.quality = Math.max(0, Math.min(100, Math.round(params.quality)));
    }
    const dataUrl = await b.tabs.captureVisibleTab(tab.windowId, captureOpts);
    const postTab = await b.tabs.get(tabId).catch(() => null);
    assertGrantStillValid(tabId, grant, isCurrent, "tabs.screenshot return");
    if (!postTab || !postTab.active || postTab.windowId !== tab.windowId) {
      throw rpcError("stale", "active tab changed during captureVisibleTab; discarding screenshot");
    }
    const comma = typeof dataUrl === "string" ? dataUrl.indexOf(",") : -1;
    return {
      base64: comma >= 0 ? dataUrl.slice(comma + 1) : String(dataUrl || ""),
      format,
      mimeType,
      activeFocused: didFocus,
      url: postTab.url || "",
    };
  }

  async function handleRpc(method, params = {}, isCurrent = () => true) {
    const b = resolveBrowser();

    async function finishCreatedTab(tab, fallbackWindowId, url, active, waitUntil, timeoutMs, focus) {
      if (!isCurrent()) {
        b.tabs.remove?.(tab.id)?.catch?.(() => {});
        throw rpcError("disconnected", "connection closed during tabs.create");
      }
      const createdGrant = net.grantTab(tab.id, "created");
      if (focus && active) {
        if (typeof tab.windowId === "number") {
          assertGrantStillValid(tab.id, createdGrant, isCurrent, "tabs.create focus window");
          await b.windows?.update?.(tab.windowId, { focused: true })?.catch?.(() => {});
        }
        assertGrantStillValid(tab.id, createdGrant, isCurrent, "tabs.create activate tab");
        await b.tabs.update(tab.id, { active: true }).catch(() => {});
      }
      const start = Date.now();
      if (url !== "about:blank" && waitUntil !== "none") {
        await bridge.waitForTabLoad(tab.id, timeoutMs, waitUntil);
        const remaining = Math.max(50, timeoutMs - (Date.now() - start));
        await maybeWaitNetworkIdle(tab.id, waitUntil, remaining, () =>
          assertGrantStillValid(tab.id, createdGrant, isCurrent, "tabs.create networkidle"),
        );
      }
      const latest = await b.tabs.get(tab.id).catch(() => tab);
      return {
        tabId: tab.id,
        windowId: latest?.windowId ?? fallbackWindowId,
        active: Boolean(latest?.active ?? tab.active),
        url: latest?.url || url,
        title: latest?.title || "",
      };
    }

    async function openTabInNewWindow(url, active, waitUntil, timeoutMs) {
      const win = await b.windows.create({ focused: active, url });
      const tab = win && win.tabs && win.tabs[0];
      if (!tab || typeof tab.id !== "number") {
        throw rpcError("protocol", "windows.create returned no tab");
      }
      return finishCreatedTab(tab, win.id, url, active, waitUntil, timeoutMs, false);
    }

    switch (method) {
      case "tabs.list": {
        if (!isCurrent()) throw rpcError("disconnected", "connection closed");
        const tabs = [];
        for (const [tabId, grant] of net.authorizedTabs.entries()) {
          try {
            const t = await b.tabs.get(tabId);
            if (typeof t.id === "number") {
              tabs.push({
                tabId: t.id,
                id: t.id,
                windowId: t.windowId ?? null,
                title: t.title || "(untitled)",
                url: t.url || "",
                active: Boolean(t.active),
                source: grant.source,
                lent: grant.source === "lent",
              });
            }
          } catch {
            net.revokeTab(tabId, false);
          }
        }
        return tabs;
      }

      case "tabs.create": {
        if (!isCurrent()) throw rpcError("disconnected", "connection closed before tabs.create");
        const url = typeof params.url === "string" && params.url.length > 0 ? params.url : "about:blank";
        const active = Boolean(params.active);
        const waitUntil = waitUntilOf(params);
        const timeoutMs = navTimeoutOf(params);
        let tab;
        try {
          tab = await b.tabs.create({ url, active });
        } catch (err) {
          if (isCurrent() && typeof b.windows?.getAll === "function") {
            const normalWindows = await b.windows.getAll({ windowTypes: ["normal"] }).catch(() => null);
            if (Array.isArray(normalWindows) && normalWindows.length === 0) {
              return openTabInNewWindow(url, active, waitUntil, timeoutMs);
            }
          }
          throw err;
        }
        if (!tab || typeof tab.id !== "number") {
          throw rpcError("protocol", "tabs.create returned no tabId");
        }
        return finishCreatedTab(tab, tab.windowId, url, active, waitUntil, timeoutMs, true);
      }

      case "tabs.close": {
        const { tabId, grant } = requireGrant(params.tabId, isCurrent);
        if (grant.source === "lent") {
          throw rpcError("refused", "cannot close a user-lent tab; use tabs.release");
        }
        const allTabs = await b.tabs.query({});
        assertGrantStillValid(tabId, grant, isCurrent, "tabs.close");
        if (Array.isArray(allTabs) && allTabs.length <= 1) {
          await b.tabs.update(tabId, { url: "about:blank" });
          if (net.hasExactGrant(tabId, grant)) net.revokeTab(tabId, false);
          return { ok: true, navigatedBlank: true };
        }
        net.revokeTab(tabId, false);
        await b.tabs.remove(tabId);
        return { ok: true };
      }

      case "tabs.release": {
        const tabId = requireTabIdNumber(params.tabId);
        if (!isCurrent()) throw rpcError("disconnected", "connection closed before tabs.release");
        const grant = net.getTabGrant(tabId);
        net.revokeTab(tabId, grant?.source === "lent", "unshared");
        onBadgeUpdate();
        return { ok: true };
      }

      case "tabs.captureNetwork": {
        const parsed = decodeNetworkCaptureParams(params);
        if (!parsed) throw rpcError("protocol", "invalid captureNetwork params");
        if (!isCurrent()) throw rpcError("disconnected", "connection closed during captureNetwork");
        if (parsed.action === "start") {
          requireGrant(parsed.tabId, isCurrent);
          net.clearCaptureEntries?.(parsed.tabId);
          net.enableCaptureLease(parsed.tabId);
          return { ok: true, active: true };
        }
        if (parsed.action === "status") {
          requireGrant(parsed.tabId, isCurrent);
          const entries = net.getCaptureEntries ? net.getCaptureEntries(parsed.tabId) : [];
          return { ok: true, active: net.hasCaptureLease(parsed.tabId), entries };
        }
        if (!net.isAuthorized(parsed.tabId) && !net.hasCaptureLease(parsed.tabId)) {
          throw rpcError("refused", `tab ${parsed.tabId} is not authorized for this connection`);
        }
        const entries =
          parsed.action === "stop" && net.getCaptureEntries ? net.getCaptureEntries(parsed.tabId) : [];
        net.disableCaptureLease(parsed.tabId);
        if (parsed.action === "cancel") net.clearCaptureEntries?.(parsed.tabId);
        return { ok: true, active: false, entries };
      }

      case "tabs.navigate": {
        const { tabId, grant } = requireGrant(params.tabId, isCurrent);
        if (typeof params.url !== "string") throw rpcError("protocol", "missing url");
        const revalidate = () => assertGrantStillValid(tabId, grant, isCurrent, "tabs.navigate");
        const res = await navigateAndWait(
          tabId,
          revalidate,
          { ...params, targetUrl: params.url, fallbackUrl: params.url },
          async () => {
            revalidate();
            await b.tabs.update(tabId, { url: params.url });
            return true;
          },
        );
        return { ok: true, url: res.url, title: res.title };
      }

      case "tabs.reload": {
        const { tabId, grant } = requireGrant(params.tabId, isCurrent);
        const revalidate = () => assertGrantStillValid(tabId, grant, isCurrent, "tabs.reload");
        const res = await navigateAndWait(tabId, revalidate, { ...params, crossDoc: true }, async () => {
          revalidate();
          await b.tabs.reload(tabId, { bypassCache: Boolean(params.bypassCache) });
          return true;
        });
        return { ok: true, url: res.url, title: res.title };
      }

      case "tabs.history": {
        const { tabId, grant } = requireGrant(params.tabId, isCurrent);
        const revalidate = () => assertGrantStillValid(tabId, grant, isCurrent, "tabs.history");
        const delta = Number(params.delta || 0);
        const navOpts = { waitUntil: waitUntilOf(params), timeoutMs: navTimeoutOf(params) };
        if (delta === 0) {
          const cur = await b.tabs.get(tabId).catch(() => null);
          return { ok: true, url: cur?.url || "", title: cur?.title || "" };
        }
        if (delta === -1 || delta === 1) {
          const step = await traverseStep(tabId, delta, revalidate, navOpts);
          if (step !== null) return step;
        }
        const res = await navigateAndWait(tabId, revalidate, navOpts, async () => {
          const goRes = await bridge.ensureContentAndSend(tabId, 0, "historyGo", { delta }, revalidate);
          return Boolean(goRes?.ok && goRes.result && goRes.result.ok);
        });
        return { ok: res.ok, url: res.url, title: res.title };
      }

      case "tabs.screenshot":
        return handleScreenshot(params, isCurrent);

      case "frame.rpc": {
        const { tabId, grant } = requireGrant(params.tabId, isCurrent);
        const revalidate = () => assertGrantStillValid(tabId, grant, isCurrent, "frame.rpc");
        const rawFrameId = params.frameId;
        if (rawFrameId !== undefined) {
          if (typeof rawFrameId !== "number" || !Number.isInteger(rawFrameId) || rawFrameId < 0) {
            throw rpcError("protocol", "frameId must be a non-negative integer");
          }
        }
        const frameId = rawFrameId === undefined ? 0 : rawFrameId;
        const action =
          typeof params.action === "string" && params.action.length > 0
            ? params.action
            : typeof params.op === "string"
              ? params.op
              : "";
        let payload =
          params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
            ? params.payload
            : params.args && typeof params.args === "object" && !Array.isArray(params.args)
              ? params.args
              : {};
        if (action === "packaged" && typeof params.script === "string" && !payload.name) {
          payload = {
            ...payload,
            name: params.script,
            args: Array.isArray(params.args)
              ? params.args
              : typeof params.message === "string"
                ? [params.message]
                : [],
            awaitPromise: Boolean(params.awaitPromise ?? payload.awaitPromise),
          };
        }
        const res = await bridge.ensureContentAndSend(tabId, frameId, action, payload, revalidate);
        revalidate();
        if (!res) throw rpcError("stale", "empty response from content script");
        if (!res.ok) throw res.error || rpcError("protocol", "content script error");
        const docToken = typeof res.docToken === "string" && res.docToken.length > 0 ? res.docToken : null;
        if (!docToken) throw rpcError("stale", "missing document identity token from frame");
        return { result: res.result, docToken };
      }

      case "frame.evalMain": {
        const { tabId, grant } = requireGrant(params.tabId, isCurrent);
        const revalidate = () => assertGrantStillValid(tabId, grant, isCurrent, "frame.evalMain");
        return handleEvalMain(b, bridge, params, tabId, revalidate);
      }

      default:
        throw rpcError("unsupported", `unknown method: ${method}`);
    }
  }

  return { handleRpc, handleScreenshot };
}
