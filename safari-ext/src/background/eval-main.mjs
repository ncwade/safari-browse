// MAIN-world evaluation handler for Safari Browse background controller.
// Security invariant: isolated-world string evaluation is disabled completely;
// if page CSP (`unsafe-eval`) blocks MAIN-world eval, we fail closed with `refused`.

import { errorMessage, makeId, rpcError } from "../shared/protocol.mjs";
import { formatPermissionError, isSafariPermissionError } from "./permissions.mjs";

export function isCspEvalError(errLike) {
  const m = errorMessage(errLike).toLowerCase();
  return (
    m.includes("content security policy") ||
    m.includes("unsafe-eval") ||
    m.includes("trusted-types-eval") ||
    m.includes("refused to evaluate a string as javascript")
  );
}

const CSP_REFUSAL_ERROR = rpcError(
  "refused",
  "Page Content Security Policy (unsafe-eval) blocked MAIN-world eval; isolated-world eval is disabled for security.",
);

function evalInMainWorldFunc(isCallArg, evalCode, taggedArgs, awaitPromise, targetMarkerId) {
  const findEvalTarget = (root, marker) => {
    if (!root || typeof root.querySelector !== "function") return null;
    const direct = root.querySelector('[data-sbx-eval-target="' + marker + '"]');
    if (direct) return direct;
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) {
        const hit = findEvalTarget(all[i].shadowRoot, marker);
        if (hit) return hit;
      }
    }
    return null;
  };
  const clearMarkers = (root) => {
    if (!root || typeof root.querySelectorAll !== "function") return;
    if (targetMarkerId) {
      const els = root.querySelectorAll('[data-sbx-eval-target="' + targetMarkerId + '"]');
      for (let i = 0; i < els.length; i++) els[i].removeAttribute("data-sbx-eval-target");
    }
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) clearMarkers(all[i].shadowRoot);
    }
  };
  const run = async () => {
    try {
      let val;
      if (isCallArg) {
        const decoded = taggedArgs.map((entry) => {
          if (entry && typeof entry === "object" && entry.kind === "undefined") return undefined;
          if (entry && typeof entry === "object" && entry.kind === "json") return entry.value;
          return entry;
        });
        const fn = (0, eval)("(" + evalCode + "\n)");
        if (targetMarkerId) {
          const el = findEvalTarget(document, targetMarkerId);
          if (el) el.removeAttribute("data-sbx-eval-target");
          val = fn.apply(globalThis, [el, ...decoded]);
        } else {
          val = fn.apply(globalThis, decoded);
        }
      } else {
        val = (0, eval)(evalCode);
      }
      if (awaitPromise && val && typeof val.then === "function") {
        val = await val;
      }
      if (val === undefined) return { ok: true, value: null };
      const s = JSON.stringify(val);
      return { ok: true, value: s === undefined ? null : JSON.parse(s) };
    } catch (err) {
      const isObj = err !== null && typeof err === "object";
      return {
        ok: false,
        error: {
          code: "js_error",
          name: isObj && typeof err.name === "string" ? err.name : null,
          message: isObj && typeof err.message === "string" ? err.message : String(err),
          stack: isObj && typeof err.stack === "string" ? err.stack : null,
          isSyntax: err instanceof SyntaxError,
        },
      };
    } finally {
      if (targetMarkerId) {
        clearMarkers(document);
      }
    }
  };
  return run();
}

export async function handleEvalMain(b, bridge, params, tabId, revalidate) {
  const rawFrameId = params.frameId;
  if (rawFrameId !== undefined) {
    if (typeof rawFrameId !== "number" || !Number.isInteger(rawFrameId) || rawFrameId < 0) {
      throw rpcError("protocol", "frameId must be a non-negative integer");
    }
  }
  const frameId = rawFrameId === undefined ? 0 : rawFrameId;
  const rawWorld =
    params.world !== undefined && params.world !== null ? String(params.world).trim() : "main";
  if (rawWorld.toLowerCase() !== "main") {
    throw rpcError(
      "refused",
      `unsupported eval world "${rawWorld}": only "main" is allowed; isolated-world eval is disabled for security.`,
    );
  }
  const scripting = b.scripting;
  if (!scripting || typeof scripting.executeScript !== "function") {
    throw rpcError("unsupported", "MAIN world execution (browser.scripting unavailable)");
  }
  const code = typeof params.expression === "string" ? params.expression : "";
  const requestedDocToken =
    typeof params.expectedDocToken === "string" && params.expectedDocToken.length > 0
      ? params.expectedDocToken
      : null;
  const ping = await bridge.ensureContentAndSend(tabId, frameId, "ping", {}, revalidate);
  const boundDocToken =
    typeof ping?.docToken === "string" && ping.docToken.length > 0 ? ping.docToken : null;
  if (!boundDocToken || (requestedDocToken && boundDocToken !== requestedDocToken)) {
    throw rpcError("stale", "document changed before MAIN world eval");
  }

  let target = { tabId, frameIds: [frameId] };
  if (typeof b.webNavigation?.getFrame === "function") {
    try {
      const frameInfo = await b.webNavigation.getFrame({ tabId, frameId });
      if (frameInfo && typeof frameInfo.documentId === "string" && frameInfo.documentId.length > 0) {
        target = { tabId, documentIds: [frameInfo.documentId] };
      }
    } catch {}
  }
  revalidate();

  let rawArgs = Array.isArray(params.args) ? params.args : [];
  let isCall = Boolean(params.isCall);
  let markerId = null;
  const hasTarget = Boolean(
    (typeof params.ref === "string" && params.ref.trim().length > 0) ||
      (typeof params.selector === "string" && params.selector.trim().length > 0),
  );
  const hasArg = Object.prototype.hasOwnProperty.call(params, "arg") && params.arg !== undefined;

  if (hasTarget) {
    markerId = makeId("el");
    const markRes = await bridge.ensureContentAndSend(
      tabId,
      frameId,
      "markEvalTarget",
      { ref: params.ref, selector: params.selector, markerId },
      revalidate,
    );
    if (!markRes || !markRes.ok) {
      throw markRes?.error || rpcError("not_found", "could not mark eval target element");
    }
    isCall = true;
    rawArgs = hasArg ? [{ kind: "json", value: params.arg }] : [];
  } else if (hasArg) {
    isCall = true;
    rawArgs = [{ kind: "json", value: null }, { kind: "json", value: params.arg }];
  }

  let first = null;
  try {
    const results = await scripting.executeScript({
      target,
      world: "MAIN",
      func: evalInMainWorldFunc,
      args: [isCall, String(code), rawArgs, Boolean(params.awaitPromise), markerId],
    });
    first = Array.isArray(results) && results[0] ? results[0].result : null;
    if (first && !first.ok && isCspEvalError(first.error)) {
      throw { ...CSP_REFUSAL_ERROR };
    }
  } catch (err) {
    if (markerId) {
      try {
        revalidate();
        await bridge.ensureContentAndSend(tabId, frameId, "clearEvalTarget", { markerId }, revalidate);
      } catch {}
    }
    if (err && typeof err === "object" && err.code === "refused") throw err;
    if (isCspEvalError(err)) throw { ...CSP_REFUSAL_ERROR };
    const tabUrl = await bridge.safeTabUrl(tabId);
    if (isSafariPermissionError(err, tabUrl)) {
      throw formatPermissionError(tabUrl, err);
    }
    throw err;
  }

  revalidate();
  if (!first) throw rpcError("stale", "MAIN world script returned no result");
  if (!first.ok) throw first.error || rpcError("js_error", "MAIN world error");
  const postPing = await bridge.ensureContentAndSend(tabId, frameId, "ping", {}, revalidate).catch(() => null);
  revalidate();
  const afterToken =
    typeof postPing?.docToken === "string" && postPing.docToken.length > 0 ? postPing.docToken : null;
  if (!afterToken || afterToken !== boundDocToken) {
    throw rpcError("stale", "document identity could not be verified after MAIN world eval");
  }
  return { result: { kind: "json", value: first.value }, docToken: afterToken };
}
