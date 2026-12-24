// Content-script messaging, load waiting, and injection bridge for Safari Browse.

import {
  CONTENT_MSG_TAG,
  CONTENT_SCRIPTS,
  errorMessage,
  isClosedTabError,
  rpcError,
} from "../shared/protocol.mjs";
import { checkSiteAccess, formatPermissionError, isSafariPermissionError } from "./permissions.mjs";

async function dispatchViaScripting(b, tabId, frameId, action, payload) {
  if (typeof b.scripting?.executeScript !== "function") return null;
  const results = await b.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: async (act, pl) => {
      const d = globalThis.__browseSafariDispatcher;
      if (!d || typeof d.dispatch !== "function") return null;
      try {
        const result = await d.dispatch(act, pl);
        return { ok: true, docToken: d.docToken, result };
      } catch (err) {
        const isObj = err !== null && typeof err === "object";
        return {
          ok: false,
          docToken: d.docToken,
          error: {
            code: isObj && typeof err.code === "string" ? err.code : "protocol",
            message: isObj && typeof err.message === "string" ? err.message : String(err),
          },
        };
      }
    },
    args: [action, payload],
  });
  const first = Array.isArray(results) && results[0] ? results[0].result : null;
  return first && typeof first === "object" && typeof first.ok === "boolean" && typeof first.docToken === "string"
    ? first
    : null;
}

export function createContentBridge(resolveBrowser) {
  async function safeTabUrl(tabId) {
    try {
      const tab = await resolveBrowser().tabs.get(tabId);
      return tab && typeof tab.url === "string" ? tab.url : "";
    } catch {
      return "";
    }
  }

  function normalizeWaitUntil(raw) {
    const v = typeof raw === "string" ? raw.toLowerCase() : "load";
    if (v === "none" || v === "commit" || v === "domcontentloaded" || v === "load" || v === "networkidle") {
      return v;
    }
    return "load";
  }

  function armTabLoad(tabId, opts = {}) {
    const b = resolveBrowser();
    const waitUntil = normalizeWaitUntil(opts.waitUntil);
    const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
      ? Math.max(0, opts.timeoutMs)
      : 10000;
    const beforeUrl = typeof opts.beforeUrl === "string" ? opts.beforeUrl : "";
    const targetUrl = typeof opts.targetUrl === "string" ? opts.targetUrl : "";
    const expectFresh = opts.expectFresh !== false;
    let crossDocNav = Boolean(opts.crossDoc);
    if (!crossDocNav && beforeUrl && targetUrl) {
      try {
        const a = new URL(beforeUrl);
        const bUrl = new URL(targetUrl);
        crossDocNav = a.origin !== bUrl.origin || a.pathname !== bUrl.pathname || a.search !== bUrl.search;
      } catch {
        crossDocNav = beforeUrl.split("#")[0] !== targetUrl.split("#")[0];
      }
    }

    if (waitUntil === "none") {
      return { wait: async () => {}, cancel: () => {} };
    }

    let done = false;
    let sawNavigationStart = false;
    let timer = null;
    let resolveFn;
    const promise = new Promise((r) => {
      resolveFn = r;
    });

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const [event, fn] of listeners) {
        event?.removeListener?.(fn);
      }
    };

    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      resolveFn();
    };

    const isTopFrameNonBlank = (details) =>
      Boolean(
        details &&
        details.tabId === tabId &&
        details.frameId === 0 &&
        typeof details.url === "string" &&
        details.url.length > 0 &&
        details.url !== "about:blank",
      );

    const isFresh = (details) =>
      !expectFresh || !beforeUrl || sawNavigationStart || details.url !== beforeUrl;

    const onBeforeNavigate = (details) => {
      if (details && details.tabId === tabId && details.frameId === 0) {
        sawNavigationStart = true;
      }
    };

    const onCommitted = (details) => {
      if (!isTopFrameNonBlank(details) || !isFresh(details)) return;
      sawNavigationStart = true;
      if (waitUntil === "commit") finish();
    };

    const onDOMContentLoaded = (details) => {
      if (!isTopFrameNonBlank(details) || !isFresh(details)) return;
      sawNavigationStart = true;
      if (waitUntil === "commit" || waitUntil === "domcontentloaded") finish();
    };

    const onCompleted = (details) => {
      if (!isTopFrameNonBlank(details) || !isFresh(details)) return;
      sawNavigationStart = true;
      finish();
    };

    const onSameDocNav = (details) => {
      if (!isTopFrameNonBlank(details) || !isFresh(details) || crossDocNav) return;
      finish();
    };

    const onUpdated = (id, changeInfo, tab) => {
      if (id !== tabId || !changeInfo) return;
      const u =
        (tab && typeof tab.url === "string" ? tab.url : "") ||
        (typeof changeInfo.url === "string" ? changeInfo.url : "");
      if (changeInfo.status === "loading") {
        sawNavigationStart = true;
        return;
      }
      if (waitUntil === "commit" && typeof changeInfo.url === "string" && changeInfo.url && changeInfo.url !== "about:blank") {
        if (!expectFresh || sawNavigationStart || (!crossDocNav && changeInfo.url !== beforeUrl) || (targetUrl && changeInfo.url === targetUrl && changeInfo.url !== beforeUrl)) {
          finish();
          return;
        }
      }
      if (changeInfo.status === "complete" && u && u !== "about:blank") {
        if (!expectFresh || sawNavigationStart || (!crossDocNav && (!beforeUrl || u !== beforeUrl))) {
          finish();
        }
      }
    };

    const listeners = [
      [b.tabs?.onUpdated, onUpdated],
      [b.webNavigation?.onBeforeNavigate, onBeforeNavigate],
      [b.webNavigation?.onCommitted, onCommitted],
      [b.webNavigation?.onDOMContentLoaded, onDOMContentLoaded],
      [b.webNavigation?.onCompleted, onCompleted],
      [b.webNavigation?.onReferenceFragmentUpdated, onSameDocNav],
      [b.webNavigation?.onHistoryStateUpdated, onSameDocNav],
    ];
    for (const [event, fn] of listeners) {
      event?.addListener?.(fn);
    }

    if (!listeners.some(([event]) => event?.addListener)) {
      finish();
    } else {
      timer = setTimeout(finish, timeoutMs);
    }

    return {
      wait: () => promise,
      cancel: finish,
    };
  }

  async function waitForTabLoad(tabId, timeoutMs = 10000, waitUntil = "load") {
    const b = resolveBrowser();
    const normalized = normalizeWaitUntil(waitUntil);
    if (normalized === "none") return;
    let initial;
    try {
      initial = await b.tabs.get(tabId);
    } catch {
      return;
    }
    if (
      initial &&
      initial.status === "complete" &&
      typeof initial.url === "string" &&
      initial.url !== "" &&
      initial.url !== "about:blank"
    ) {
      return;
    }
    const waiter = armTabLoad(tabId, { waitUntil: normalized, timeoutMs, expectFresh: false });
    await waiter.wait();
  }

  function rethrowTerminalError(err, tabUrl) {
    if (err && typeof err === "object" && typeof err.code === "string") throw err;
    if (isClosedTabError(err)) throw rpcError("closed", errorMessage(err));
    if (isSafariPermissionError(err, tabUrl)) throw formatPermissionError(tabUrl, err);
  }

  async function tryInject(b, tabId, frameId, revalidate) {
    try {
      revalidate?.();
      if (typeof b.scripting?.executeScript === "function") {
        await b.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          files: CONTENT_SCRIPTS,
        });
        return { injected: true, error: null };
      }
      if (typeof b.tabs?.executeScript === "function") {
        for (const file of CONTENT_SCRIPTS) {
          await b.tabs.executeScript(tabId, { file, frameId, runAt: "document_idle", matchAboutBlank: true });
        }
        return { injected: true, error: null };
      }
      return { injected: false, error: null };
    } catch (injErr) {
      rethrowTerminalError(injErr, await safeTabUrl(tabId));
      return { injected: false, error: injErr };
    }
  }

  async function ensureContentAndSend(tabId, frameId, action, payload, revalidate) {
    const b = resolveBrowser();
    const msg = { [CONTENT_MSG_TAG]: true, action, payload, topFrameOnly: frameId === 0 };
    const maxAttempts = 20;
    const retryDelayMs = 150;
    let injectedUrl = null;
    let lastErr = null;
    let injectErr = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      revalidate?.();
      try {
        let res = await b.tabs.sendMessage(tabId, msg, { frameId });
        if ((res === undefined || res === null) && frameId === 0) {
          res = await b.tabs.sendMessage(tabId, msg).catch(() => undefined);
        }
        if (res !== undefined && res !== null) return res;
        lastErr = new Error("empty response from content script");
      } catch (err) {
        rethrowTerminalError(err, await safeTabUrl(tabId));
        lastErr = err;
        const m = errorMessage(err);
        const missingReceiver =
          m.includes("Could not establish connection") ||
          m.includes("Receiving end does not exist") ||
          m.includes("No matching message handler");
        if (!missingReceiver) throw rpcError("stale", m);
      }

      const tab = await b.tabs.get(tabId).catch(() => null);
      const tabUrl = tab && typeof tab.url === "string" ? tab.url : "";
      if (!tabUrl || tabUrl === "about:blank" || tab?.status === "loading") {
        await waitForTabLoad(tabId, 5000);
        continue;
      }

      const access = await checkSiteAccess(b, tabUrl);
      if (access.granted === false) throw formatPermissionError(tabUrl, lastErr);

      if (typeof b.scripting?.executeScript === "function") {
        try {
          revalidate?.();
          const directRes = await dispatchViaScripting(b, tabId, frameId, action, payload);
          if (directRes !== null) return directRes;
        } catch (directErr) {
          rethrowTerminalError(directErr, tabUrl);
          if (!injectErr) injectErr = directErr;
        }
      }

      if (injectedUrl !== tabUrl) {
        injectedUrl = tabUrl;
        const res = await tryInject(b, tabId, frameId, revalidate);
        if (res.error) injectErr = res.error;
        if (res.injected) continue;
      }

      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }

    const tab = await b.tabs.get(tabId).catch(() => null);
    const tabUrl = tab && typeof tab.url === "string" ? tab.url : "";
    const access = await checkSiteAccess(b, tabUrl);
    const finalErr = injectErr || lastErr;
    if (access.granted === false || (finalErr && isSafariPermissionError(finalErr, tabUrl))) {
      throw formatPermissionError(tabUrl, finalErr);
    }
    const diag = `url=${tabUrl || "?"} status=${tab?.status || "?"} active=${Boolean(tab?.active)}`;
    throw rpcError(
      "stale",
      `${errorMessage(finalErr || new Error("empty response from content script"))} [diag: ${diag}]`,
    );
  }

  return { safeTabUrl, armTabLoad, waitForTabLoad, ensureContentAndSend };
}
