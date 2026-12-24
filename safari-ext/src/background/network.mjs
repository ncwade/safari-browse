// Tab ownership grants, capture leases, and feature-detected observe-only webRequest monitoring.
// Security invariants:
// 1. ZERO webRequest listeners are registered at idle; listeners exist ONLY for authorized tabs with an active
//    capture lease.
// 2. Metadata-only: `requestBody` and `requestHeaders` extraInfoSpecs are NEVER requested, POST bytes are never
//    decoded, and sensitive headers are stripped.
// 3. Fully guards against missing `browser.webRequest` in Safari environments.

import { getBrowser, rpcError } from "../shared/protocol.mjs";

const MAX_HOPS = 2000;
const MAX_CAPTURE_ENTRIES = 500;

const METADATA_SAFE_HEADERS = new Set([
  "content-type",
  "content-length",
  "location",
  "cache-control",
  "etag",
  "last-modified",
  "content-encoding",
  "content-disposition",
]);

const REDACTED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
  "proxy-authenticate",
  "www-authenticate",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
]);

const SENSITIVE_HEADER_RE = /(?:token|secret|key|auth|cookie|session|password|csrf|signature)/i;

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "client_secret",
  "password",
  "passwd",
  "sig",
  "signature",
  "auth",
  "session",
  "session_id",
  "sessionid",
  "code",
]);

const SENSITIVE_QUERY_KEY_RE = /(?:token|secret|password|api_key|apikey|signature|credential|^x-amz-)/i;

export function isSensitiveHeader(name) {
  const lower = String(name || "").toLowerCase();
  return !lower || REDACTED_HEADERS.has(lower) || SENSITIVE_HEADER_RE.test(lower);
}

function isSensitiveQueryKey(decodedKey) {
  const lower = String(decodedKey || "").toLowerCase();
  return SENSITIVE_QUERY_KEYS.has(lower) || SENSITIVE_QUERY_KEY_RE.test(lower);
}

function redactParamList(raw) {
  return raw
    .split("&")
    .map((part) => {
      if (!part) return part;
      const eq = part.indexOf("=");
      if (eq < 0) return part;
      const key = part.slice(0, eq);
      let decodedKey = key;
      try {
        decodedKey = decodeURIComponent(key.replace(/\+/g, " "));
      } catch {}
      return isSensitiveQueryKey(decodedKey) ? `${key}=[REDACTED]` : part;
    })
    .join("&");
}

export function redactUrl(rawUrl) {
  const s = String(rawUrl || "");
  if (!s) return "";
  const schemeIdx = s.indexOf("://");
  let prefix = "";
  let rest = s;
  if (schemeIdx >= 0) {
    prefix = s.slice(0, schemeIdx + 3);
    rest = s.slice(schemeIdx + 3);
  }
  let authEnd = rest.length;
  for (const delim of ["/", "\\", "?", "#"]) {
    const idx = rest.indexOf(delim);
    if (idx >= 0 && idx < authEnd) authEnd = idx;
  }

  let authority = rest.slice(0, authEnd);
  const atIdx = authority.lastIndexOf("@");
  if (atIdx >= 0) {
    authority = `[REDACTED]@${authority.slice(atIdx + 1)}`;
  }

  let tail = rest.slice(authEnd);
  const hashInTail = tail.indexOf("#");
  let beforeHash = hashInTail >= 0 ? tail.slice(0, hashInTail) : tail;
  let fragment = hashInTail >= 0 ? tail.slice(hashInTail + 1) : null;

  const qInTail = beforeHash.indexOf("?");
  if (qInTail >= 0) {
    beforeHash = `${beforeHash.slice(0, qInTail)}?${redactParamList(beforeHash.slice(qInTail + 1))}`;
  }

  if (fragment !== null) {
    const qInFrag = fragment.indexOf("?");
    if (qInFrag >= 0) {
      fragment = `${fragment.slice(0, qInFrag)}?${redactParamList(fragment.slice(qInFrag + 1))}`;
    } else if (fragment.includes("=")) {
      fragment = redactParamList(fragment);
    }
    tail = `${beforeHash}#${fragment}`;
  } else {
    tail = beforeHash;
  }

  return prefix + authority + tail;
}

function normalizeHeaders(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const h of list) {
    const name = String((h && h.name) || "");
    const lower = name.toLowerCase();
    if (!name || isSensitiveHeader(lower) || !METADATA_SAFE_HEADERS.has(lower)) continue;
    let value = String((h && h.value) || "");
    if (lower === "location" || lower === "referer") {
      value = redactUrl(value);
    }
    out.push([name, value]);
  }
  return out;
}

export function createNetworkManager(opts = {}) {
  const onBadgeChange = typeof opts.onBadgeChange === "function" ? opts.onBadgeChange : () => {};
  const resolveBrowser = () => opts.browser ?? getBrowser();

  const authorizedTabs = new Map();
  const captureLeases = new Set();
  const captureListeners = new Map();
  const captureEntries = new Map();
  const requestHops = new Map();
  let emitFn = () => {};

  function recordCaptureEntry(tabId, reqId, patch) {
    let bucket = captureEntries.get(tabId);
    if (!bucket) {
      bucket = new Map();
      captureEntries.set(tabId, bucket);
    }
    const existing = bucket.get(reqId);
    if (existing) {
      Object.assign(existing, patch);
      return;
    }
    if (bucket.size >= MAX_CAPTURE_ENTRIES) {
      const oldest = bucket.keys().next().value;
      if (oldest !== undefined) bucket.delete(oldest);
    }
    bucket.set(reqId, { requestId: reqId, ...patch });
  }

  function getCaptureEntries(tabId) {
    const bucket = captureEntries.get(tabId);
    return bucket ? Array.from(bucket.values()) : [];
  }

  function clearCaptureEntries(tabId) {
    captureEntries.delete(tabId);
  }

  function hasWebRequest() {
    const b = resolveBrowser();
    return Boolean(b && b.webRequest && b.webRequest.onBeforeRequest);
  }

  function isAuthorized(tabId) {
    return authorizedTabs.has(tabId);
  }

  function getTabGrant(tabId) {
    return authorizedTabs.get(tabId);
  }

  function hasExactGrant(tabId, grant) {
    const cur = authorizedTabs.get(tabId);
    return cur !== undefined && cur.id === grant.id;
  }

  function grantTab(tabId, source) {
    const existing = authorizedTabs.get(tabId);
    if (existing) return existing;
    const grant = { id: Symbol("tab-grant"), source, grantedAt: Date.now() };
    authorizedTabs.set(tabId, grant);
    onBadgeChange();
    return grant;
  }

  function currentHopId(rawId) {
    const state = requestHops.get(rawId);
    return state ? `${rawId}:r${state.hop}` : rawId;
  }

  function bumpHop(rawId, url) {
    const prev = requestHops.get(rawId);
    if (requestHops.size >= MAX_HOPS) {
      const oldest = requestHops.keys().next().value;
      if (oldest !== undefined) requestHops.delete(oldest);
    }
    requestHops.set(rawId, { hop: (prev ? prev.hop : 0) + 1, previousUrl: url });
  }

  function removeCaptureListeners(tabId) {
    const listeners = captureListeners.get(tabId);
    if (!listeners) return;
    captureListeners.delete(tabId);
    const wr = resolveBrowser()?.webRequest;
    if (!wr) return;
    for (const [event, fn] of listeners) {
      event?.removeListener(fn);
    }
  }

  function installCaptureListeners(tabId) {
    if (!hasWebRequest()) return;
    const wr = resolveBrowser().webRequest;
    removeCaptureListeners(tabId);
    const filter = { urls: ["<all_urls>"], tabId };
    const isCaptureActive = (d) =>
      d.tabId === tabId && authorizedTabs.has(tabId) && captureLeases.has(tabId);

    const onBeforeRequest = (d) => {
      if (!isCaptureActive(d)) return;
      const rawId = String(d.requestId);
      const prev = requestHops.get(rawId);
      const reqId = prev ? `${rawId}:r${prev.hop}` : rawId;
      const payload = {
        tabId: d.tabId,
        frameId: d.frameId ?? 0,
        requestId: reqId,
        redirectOf: prev ? redactUrl(prev.previousUrl) : null,
        url: redactUrl(d.url || ""),
        method: d.method || "GET",
        resourceType: d.type || "other",
      };
      recordCaptureEntry(tabId, reqId, {
        url: payload.url,
        method: payload.method,
        resourceType: payload.resourceType,
        ...(payload.redirectOf ? { redirectOf: payload.redirectOf } : {}),
        startedAt: Date.now(),
      });
      emitFn("net.started", payload);
    };

    const emitResponseHeaders = (d, reqId) => {
      const headers = normalizeHeaders(d.responseHeaders);
      recordCaptureEntry(tabId, reqId, { status: d.statusCode || 0, headers });
      emitFn("net.headers", {
        tabId: d.tabId,
        requestId: reqId,
        direction: "response",
        status: d.statusCode || 0,
        statusText: d.statusLine || "",
        headers,
      });
      return headers;
    };

    const onBeforeRedirect = (d) => {
      if (!isCaptureActive(d)) return;
      const rawId = String(d.requestId);
      const reqId = currentHopId(rawId);
      const headers = emitResponseHeaders(d, reqId);
      recordCaptureEntry(tabId, reqId, { finished: true });
      emitFn("net.finished", { tabId: d.tabId, requestId: reqId, status: d.statusCode || 0, headers });
      bumpHop(rawId, redactUrl(d.url || ""));
    };

    const onResponseStarted = (d) => {
      if (!isCaptureActive(d)) return;
      emitResponseHeaders(d, currentHopId(String(d.requestId)));
    };

    const onCompleted = (d) => {
      if (!isCaptureActive(d)) return;
      const rawId = String(d.requestId);
      const reqId = currentHopId(rawId);
      requestHops.delete(rawId);
      const headers = normalizeHeaders(d.responseHeaders);
      recordCaptureEntry(tabId, reqId, { status: d.statusCode || 0, headers, finished: true });
      emitFn("net.finished", { tabId: d.tabId, requestId: reqId, status: d.statusCode || 0, headers });
    };

    const onErrorOccurred = (d) => {
      if (!isCaptureActive(d)) return;
      const rawId = String(d.requestId);
      const reqId = currentHopId(rawId);
      requestHops.delete(rawId);
      const error = d.error || "request failed";
      recordCaptureEntry(tabId, reqId, { error, finished: true });
      emitFn("net.failed", { tabId: d.tabId, requestId: reqId, error });
    };

    const listeners = [
      [wr.onBeforeRequest, onBeforeRequest],
      [wr.onBeforeRedirect, onBeforeRedirect, ["responseHeaders"]],
      [wr.onResponseStarted, onResponseStarted, ["responseHeaders"]],
      [wr.onCompleted, onCompleted, ["responseHeaders"]],
      [wr.onErrorOccurred, onErrorOccurred],
    ];
    for (const [event, fn, extra] of listeners) {
      if (extra) event?.addListener(fn, filter, extra);
      else event?.addListener(fn, filter);
    }
    captureListeners.set(tabId, listeners);
  }

  function enableCaptureLease(tabId) {
    if (!hasWebRequest()) {
      throw rpcError("unsupported", "browser.webRequest is unavailable in this Safari environment");
    }
    if (captureLeases.has(tabId)) return;
    captureLeases.add(tabId);
    if (!captureListeners.has(tabId)) {
      installCaptureListeners(tabId);
    }
  }

  function disableCaptureLease(tabId) {
    const existed = captureLeases.delete(tabId);
    removeCaptureListeners(tabId);
    return existed;
  }

  function hasCaptureLease(tabId) {
    return captureLeases.has(tabId);
  }

  function revokeTab(tabId, notifyRelay = false, reason = "removed") {
    const grant = authorizedTabs.get(tabId);
    authorizedTabs.delete(tabId);
    disableCaptureLease(tabId);
    captureEntries.delete(tabId);
    onBadgeChange();
    if (notifyRelay && grant) {
      emitFn(reason === "unshared" ? "tab.unshared" : "tab.removed", { tabId });
    }
  }

  function clearAll() {
    for (const tabId of [...captureListeners.keys()]) removeCaptureListeners(tabId);
    authorizedTabs.clear();
    captureLeases.clear();
    captureEntries.clear();
    requestHops.clear();
    onBadgeChange();
  }

  function attachListeners(emit) {
    emitFn = emit;
    const b = resolveBrowser();
    if (!b) return;

    const emitNav = (event, d, extra = {}) => {
      if (isAuthorized(d.tabId)) emitFn(event, { tabId: d.tabId, frameId: d.frameId, ...extra, url: d.url || "" });
    };

    const listeners = [
      [b.tabs?.onCreated, (tab) => {
        if (typeof tab.id !== "number" || typeof tab.openerTabId !== "number") return;
        if (!authorizedTabs.has(tab.openerTabId)) return;
        grantTab(tab.id, "popup");
        emitFn("tab.created", {
          tabId: tab.id,
          openerTabId: tab.openerTabId,
          windowId: tab.windowId ?? null,
          url: tab.url || tab.pendingUrl || "about:blank",
        });
      }],
      [b.tabs?.onRemoved, (tabId) => revokeTab(tabId, true, "removed")],
      [b.webNavigation?.onCommitted, (d) => emitNav("nav.committed", d, { parentFrameId: d.parentFrameId ?? -1 })],
      [b.webNavigation?.onDOMContentLoaded, (d) => emitNav("nav.domContentLoaded", d)],
      [b.webNavigation?.onCompleted, (d) => emitNav("nav.completed", d)],
      [b.webNavigation?.onReferenceFragmentUpdated, (d) => emitNav("nav.urlChanged", d)],
      [b.webNavigation?.onHistoryStateUpdated, (d) => emitNav("nav.urlChanged", d)],
    ];
    for (const [event, fn] of listeners) {
      event?.addListener(fn);
    }
  }

  return {
    authorizedTabs,
    captureLeases,
    hasWebRequest,
    isAuthorized,
    getTabGrant,
    hasExactGrant,
    grantTab,
    revokeTab,
    enableCaptureLease,
    disableCaptureLease,
    hasCaptureLease,
    getCaptureEntries,
    clearCaptureEntries,
    clearAll,
    attachListeners,
  };
}
