// Isolated-world content script RPC receiver for Safari Browse (MV2 WebExtension).
// Security invariants:
// 1. NEVER executes arbitrary agent-supplied JavaScript (no `eval` or `new Function`).
// 2. Only accepts messages from this extension's own background page (`sender.id === runtime.id`).
// 3. Page helpers, ARIA/selector engine, and packaged scripts are bundled into
//    `content-bundle.js` and invoked ONLY by validated named operation IDs + structured data args.
// 4. Every response includes this document's `docToken`, and operations with `expectedDocToken` fail closed if stale.

import { createPageHelpers } from "../helpers/index.mjs";
import { PACKAGED_HANDLERS } from "../helpers/packaged.mjs";
import { CONTENT_MSG_TAG, HELPERS_VERSION, getBrowser, hasBrowser, makeId } from "../shared/protocol.mjs";
import { dispatchHighLevelAction } from "./actions.mjs";

const GUARD = Symbol.for("__safari_browse_content_v1");

function codedError(code, message) {
  const err = new Error(message);
  err.__sbxCode = code;
  return err;
}

function defaultCaptureSettings(overrides) {
  return {
    compact: false,
    depth: 12,
    maxCandidates: 250,
    expandNavigation: false,
    interactive: false,
    maxItems: 120,
    ...(overrides && typeof overrides === "object" ? overrides : {}),
  };
}

function buildRefsFromAriaSnapshot(ariaJsonOrEnvelope) {
  const root =
    ariaJsonOrEnvelope && typeof ariaJsonOrEnvelope === "object" && !Array.isArray(ariaJsonOrEnvelope) && "json" in ariaJsonOrEnvelope
      ? ariaJsonOrEnvelope.json
      : ariaJsonOrEnvelope;
  const refs = [];
  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node !== "object") return;
    if (typeof node.ref === "string" && node.ref.length > 0 && typeof node.role === "string") {
      refs.push({
        id: node.ref,
        role: node.role,
        name: typeof node.name === "string" ? node.name : null,
        selector: `aria-ref=${node.ref}`,
      });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  walk(root);
  return refs;
}

export function createContentDispatcher(options = {}) {
  const docToken = typeof options.docToken === "string" ? options.docToken : makeId("doc");
  let cachedHelpers = null;

  function toJsonSafe(value) {
    if (value === undefined || value === null) return null;
    const t = typeof value;
    if (t === "boolean" || t === "string") return value;
    if (t === "number") return Number.isFinite(value) ? value : null;
    if (t === "bigint") return value.toString();
    if (t === "function" || t === "symbol") return null;
    try {
      const s = JSON.stringify(value);
      return s === undefined ? null : JSON.parse(s);
    } catch {
      return null;
    }
  }

  function installHelpersInternal(reuseExisting = true) {
    if (reuseExisting && cachedHelpers) {
      return { helpersObj: cachedHelpers, reused: true };
    }
    const factory = typeof options.createHelpers === "function" ? options.createHelpers : createPageHelpers;
    cachedHelpers = factory();
    return { helpersObj: cachedHelpers, reused: false };
  }

  function ensureHelpersObj() {
    return installHelpersInternal(true).helpersObj;
  }

  function formatError(err) {
    if (err && typeof err.__sbxCode === "string") {
      return { code: err.__sbxCode, message: err.message };
    }
    const isObj = err !== null && typeof err === "object";
    return {
      code: "js_error",
      name: isObj && typeof err.name === "string" ? err.name : null,
      message: isObj && typeof err.message === "string" ? err.message : String(err),
      stack: isObj && typeof err.stack === "string" ? err.stack : null,
      isSyntax: err instanceof SyntaxError,
    };
  }

  async function handlePackaged(name, args, awaitPromise) {
    const scripts = options.packaged || PACKAGED_HANDLERS;
    if (
      typeof name !== "string" ||
      !Object.prototype.hasOwnProperty.call(scripts, name) ||
      typeof scripts[name] !== "function"
    ) {
      throw codedError("unsupported", `packaged script not allowed: ${String(name)}`);
    }
    let val = scripts[name](...(Array.isArray(args) ? args : []));
    if (awaitPromise && val && typeof val.then === "function") val = await val;
    return { kind: "json", value: toJsonSafe(val) };
  }

  async function handleSnapshotCapture(payload) {
    const res = installHelpersInternal(payload.reuseHelpers !== false);
    const helpersObj = res.helpersObj;
    const installedHelpers = !res.reused;

    if (payload.settle === true) {
      await Promise.resolve(helpersObj.domQuiet());
    }

    // Resolve any payload.ref and payload.selector targets BEFORE ariaSnapshot clears refElements.
    const hasRefPayload = Boolean(payload.ref && typeof payload.ref === "object");
    let refCaptureRoot = null;
    if (hasRefPayload) {
      if (typeof payload.ref.id === "string" && payload.ref.id.length > 0) {
        try {
          const hit = helpersObj.ariaRef(payload.ref.id);
          if (hit && typeof hit === "object") refCaptureRoot = hit;
        } catch {}
      }
      if (!refCaptureRoot && typeof payload.ref.selector === "string" && payload.ref.selector.length > 0) {
        try {
          const hit = helpersObj.query(payload.ref.selector);
          if (hit && typeof hit === "object") refCaptureRoot = hit;
        } catch {}
      }
      if (!refCaptureRoot) {
        const refLabel = typeof payload.ref.id === "string" ? payload.ref.id : String(payload.ref.selector || "");
        throw codedError("stale", `ref '${refLabel}' was not found or is stale; take a new snapshot`);
      }
    }

    const hasSelectorPayload = typeof payload.selector === "string" && payload.selector.length > 0;
    let selectorCaptureRoot = null;
    if (hasSelectorPayload) {
      selectorCaptureRoot = helpersObj.query(payload.selector);
      if (!selectorCaptureRoot) {
        throw codedError("not_found", `selector '${payload.selector}' did not match any element`);
      }
    }

    // Build ARIA snapshot and populate refElements IN PLACE before capture()
    // so capture.entries[].ref is populated on the very first snapshot.
    let aria = null;
    let ariaYaml = null;
    let ariaRefs = [];
    if (payload.includeAria !== false) {
      let rootEl = document.body || document.documentElement;
      if (typeof payload.rootSelector === "string" && payload.rootSelector.length > 0) {
        rootEl = helpersObj.query(payload.rootSelector);
        if (!rootEl) {
          throw codedError("not_found", `rootSelector '${payload.rootSelector}' did not match any element`);
        }
      }
      const ariaOpts = payload.ariaOptions && typeof payload.ariaOptions === "object" ? { ...payload.ariaOptions } : {};
      if (typeof payload.maxNodes === "number" && payload.maxNodes > 0) {
        ariaOpts.maxNodes = payload.maxNodes;
      }
      if (payload.mergeRefs) ariaOpts.mergeRefs = true;
      aria = helpersObj.ariaSnapshot(rootEl, ariaOpts);
      const renderRoot = aria && typeof aria === "object" && !Array.isArray(aria) && "json" in aria ? aria.json : aria;
      ariaYaml = helpersObj.renderAria(renderRoot, { includeUrls: Boolean(payload.includeUrls) });
      ariaRefs = buildRefsFromAriaSnapshot(aria);
    } else if (!payload.mergeRefs && helpersObj.refElements instanceof Map) {
      helpersObj.refElements.clear();
    }

    let refsRemembered = 0;
    const resolvedRefs = [];
    if (ariaRefs.length > 0) {
      for (const ref of ariaRefs) {
        try {
          const el = helpersObj.ariaRef(ref.id);
          if (el && typeof el === "object") {
            resolvedRefs.push([ref.id, el]);
          }
        } catch {}
      }
      refsRemembered = resolvedRefs.length;
    }
    if (helpersObj.refElements instanceof Map) {
      for (const [id, el] of resolvedRefs) {
        if (!helpersObj.refElements.has(id)) {
          helpersObj.refElements.set(id, typeof WeakRef === "function" ? new WeakRef(el) : { deref: () => el });
        }
      }
    }

    const settings = defaultCaptureSettings(payload.settings);
    const captureResult = hasSelectorPayload
      ? helpersObj.captureElement(selectorCaptureRoot, settings)
      : refCaptureRoot
        ? helpersObj.captureElement(refCaptureRoot, settings)
        : helpersObj.capture(settings);

    return {
      kind: "snapshotCapture",
      installedHelpers,
      capture: toJsonSafe(captureResult),
      aria: toJsonSafe(aria),
      ariaYaml: typeof ariaYaml === "string" ? ariaYaml : null,
      truncated: Boolean(aria && typeof aria === "object" && aria.truncated),
      refsRemembered,
      refs: ariaRefs,
      href: typeof location !== "undefined" ? location.href : "",
      title: typeof document !== "undefined" ? document.title || "" : "",
    };
  }

  async function dispatch(action, payload = {}) {
    if (typeof payload.expectedDocToken === "string" && payload.expectedDocToken.length > 0 && payload.expectedDocToken !== docToken) {
      throw codedError("stale", `document changed before action ${action}`);
    }

    const highLevel = await dispatchHighLevelAction(action, payload, ensureHelpersObj);
    if (highLevel !== undefined) return highLevel;

    switch (action) {
      case "ping":
        return {
          ok: true,
          href: typeof location !== "undefined" ? location.href : "",
          origin: typeof location !== "undefined" ? location.origin || "" : "",
          name: typeof window !== "undefined" ? window.name || "" : "",
          docToken,
          helpersVersion: HELPERS_VERSION,
        };

      case "snapshotCapture":
        return handleSnapshotCapture(payload);

      case "packaged":
        return handlePackaged(payload.name, payload.args, Boolean(payload.awaitPromise));

      case "clearEvalTarget": {
        const markerId = typeof payload.markerId === "string" ? payload.markerId : "";
        let removed = 0;
        const clear = (root) => {
          if (!root || typeof root.querySelectorAll !== "function") return;
          const sel = markerId ? `[data-sbx-eval-target="${markerId}"]` : "[data-sbx-eval-target]";
          const els = root.querySelectorAll(sel);
          for (let i = 0; i < els.length; i++) {
            els[i].removeAttribute?.("data-sbx-eval-target");
            removed++;
          }
          const all = root.querySelectorAll("*");
          for (let i = 0; i < all.length; i++) {
            if (all[i].shadowRoot) clear(all[i].shadowRoot);
          }
        };
        clear(typeof document !== "undefined" ? document : null);
        return { ok: true, removed };
      }

      case "evaluate":
      case "call":
        throw codedError("unsupported", "isolated eval is not available in the Safari WebExtension content script");

      case "historyGo": {
        const before = history.length;
        history.go(Number(payload.delta || 0));
        return { ok: before > 1 };
      }

      default:
        throw codedError("unsupported", `unknown content action: ${action}`);
    }
  }

  return Object.freeze({
    docToken,
    dispatch,
    handleMessage(msg, sender) {
      const b = options.browser ?? getBrowser();
      const myId = b && b.runtime ? b.runtime.id : undefined;
      if (!sender || !myId || sender.id !== myId) return undefined;
      if (!msg || typeof msg !== "object" || msg[CONTENT_MSG_TAG] !== true) return undefined;
      if (msg.topFrameOnly && typeof window !== "undefined" && window !== window.top) return undefined;
      const action = typeof msg.action === "string" ? msg.action : "";
      const payload = msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload) ? msg.payload : {};
      return dispatch(action, payload)
        .then((result) => ({ ok: true, docToken, result }))
        .catch((err) => ({ ok: false, docToken, error: formatError(err) }));
    },
  });
}

globalThis.__browseSafariCreateDispatcher = createContentDispatcher;

const g = globalThis;
if (hasBrowser() && getBrowser().runtime?.onMessage && !g[GUARD]) {
  g[GUARD] = true;
  const dispatcher = createContentDispatcher();
  Object.defineProperty(g, "__browseSafariDispatcher", {
    value: dispatcher,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  getBrowser().runtime.onMessage.addListener((msg, sender) => dispatcher.handleMessage(msg, sender));
}
