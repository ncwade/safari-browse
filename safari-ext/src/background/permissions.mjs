// Safari per-site website permission detection & actionable diagnostics.

import { errorMessage } from "../shared/protocol.mjs";

export function extractHttpDomain(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

export function extractOriginPattern(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return null;
  }
}

export function isSafariPermissionError(err, tabUrl) {
  if (!extractHttpDomain(tabUrl)) return false;
  const m = errorMessage(err).toLowerCase();
  return (
    m.includes("do not have permission") ||
    m.includes("does not have permission") ||
    m.includes("missing host permission") ||
    m.includes("host permission") ||
    m.includes("cannot access contents of url") ||
    m.includes("cannot access url") ||
    m.includes("cannot access this page") ||
    m.includes("access to this website") ||
    m.includes("extension does not have permission") ||
    m.includes("not allowed to access") ||
    m.includes("does not have access") ||
    m.includes("not granted") ||
    m.includes("unable to access") ||
    m.includes("permission denied")
  );
}

export function formatPermissionError(tabUrl, err) {
  const domain = extractHttpDomain(tabUrl) || "this site";
  const detail = err ? ` (${errorMessage(err)})` : "";
  return {
    code: "permission_denied",
    domain,
    message: `Safari has not granted website access for ${domain}. Open Safari -> Settings -> Extensions -> Safari Browse and enable access for ${domain} (or All Websites)${detail}.`,
  };
}

export async function checkSiteAccess(browserObj, rawUrl) {
  const domain = extractHttpDomain(rawUrl);
  const pattern = extractOriginPattern(rawUrl);
  if (!domain || !pattern) {
    return { domain: null, granted: false, reason: "not_http" };
  }
  const perms = browserObj && browserObj.permissions;
  if (!perms || typeof perms.contains !== "function") {
    return { domain, granted: null, reason: "api_unavailable" };
  }
  try {
    const granted = Boolean(await perms.contains({ origins: [pattern] }));
    return {
      domain,
      granted,
      reason: granted ? "granted" : "missing_host_permission",
      ...(granted
        ? {}
        : {
            hint: `Enable ${domain} in Safari -> Settings -> Extensions -> Safari Browse.`,
          }),
    };
  } catch (err) {
    return { domain, granted: null, reason: errorMessage(err) };
  }
}
