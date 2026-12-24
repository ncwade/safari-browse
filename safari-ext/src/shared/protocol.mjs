// Shared protocol constants and tiny pure helpers for Safari Browse WebExtension.

import protocolConfig from "../../../protocol.json" with { type: "json" };

export const NATIVE_APP_ID = "com.ncwade.safari-browse";
export const HELPERS_VERSION = protocolConfig.helpersVersion;
export const BROWSER_NAME = "Safari";
export const DEFAULT_POLL_TIMEOUT_MS = protocolConfig.defaultPollTimeoutMs;
export const KEEPALIVE_ALARM_NAME = "safari-browse-keepalive";
export const KEEPALIVE_PERIOD_MINUTES = 0.4; // ~24s
export const CONTENT_SCRIPTS = ["content-bundle.js"];
export const CONTENT_MSG_TAG = "__sbx";
export const UI_MSG_TAG = "__sbxUi";

export const PACKAGED_SCRIPTS = protocolConfig.packagedScripts;
export const ALLOWED_EVENTS = new Set(protocolConfig.allowedEvents);
export const RPC_METHODS = new Set(protocolConfig.rpcMethods);

export function rpcError(code, message) {
  return { code, message };
}

export function getBrowser() {
  if (typeof globalThis.browser !== "undefined" && globalThis.browser) {
    return globalThis.browser;
  }
  if (typeof globalThis.chrome !== "undefined" && globalThis.chrome) {
    return globalThis.chrome;
  }
  return null;
}

export function hasBrowser() {
  return getBrowser() !== null;
}

export function errorMessage(err) {
  if (err && typeof err === "object" && typeof err.message === "string") {
    return err.message;
  }
  return String(err);
}

export function isClosedTabError(err) {
  const m = errorMessage(err).toLowerCase();
  return (
    m.includes("invalid tab id") ||
    m.includes("no tab with id") ||
    m.includes("tab was closed")
  );
}

export function isShareableTabUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseSafariVersion(userAgent) {
  const ua =
    typeof userAgent === "string"
      ? userAgent
      : typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
        ? navigator.userAgent
        : "";
  const match = ua.match(/Version\/([0-9]+(?:\.[0-9]+)*)/);
  if (match && match[1]) return match[1];
  const webkitMatch = ua.match(/AppleWebKit\/([0-9]+(?:\.[0-9]+)*)/);
  if (webkitMatch && webkitMatch[1]) return `webkit-${webkitMatch[1]}`;
  return "unknown";
}

export function slugifyProfileName(name) {
  const slug = String(name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "default";
}

export function decodeNetworkCaptureParams(params) {
  if (!params || typeof params !== "object") return null;
  const tabId = params.tabId;
  if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0) return null;
  const rawAction = typeof params.action === "string" ? params.action.trim().toLowerCase() : "";
  const action =
    rawAction === "start" || rawAction === "status" || rawAction === "stop" || rawAction === "cancel"
      ? rawAction
      : Boolean(params.enabled)
        ? "start"
        : "stop";
  const enabled =
    typeof params.enabled === "boolean" ? params.enabled : action === "start";
  return { tabId, action, enabled };
}

export function makeId(prefix = "id") {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
