// Safari Browse DOM helpers (bundled into `content-bundle.js`).

import {
  buildAriaTree,
  buildCaptureResult,
  renderAriaYaml,
} from "./aria.mjs";
import { queryAll, queryOne } from "./selectors.mjs";

function setNativeValue(el, value) {
  const proto = el.tagName === "TEXTAREA"
    ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null)
    : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null);
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
  if (desc && typeof desc.set === "function") desc.set.call(el, value);
  else el.value = value;
}

export function createPageHelpers() {
  const refElements = new Map();

  const resolveRef = (refId) => {
    if (typeof refId !== "string" || !refElements.has(refId)) return null;
    const entry = refElements.get(refId);
    const el = entry && typeof entry.deref === "function" ? entry.deref() : entry;
    return el && el.isConnected !== false ? el : null;
  };

  const helpers = {
    refElements,
    capture(settings) {
      return buildCaptureResult(null, settings, refElements);
    },
    captureSelector(selector, settings) {
      const root = queryOne(selector, refElements);
      if (!root) return { entries: [], truncated: false };
      return buildCaptureResult(root, settings, refElements);
    },
    captureRef(id, _role, _name, selector, settings) {
      const root = resolveRef(id) || (selector ? queryOne(selector, refElements) : null);
      if (!root) return { entries: [], truncated: false };
      return buildCaptureResult(root, settings, refElements);
    },
    captureElement(root, settings) {
      return buildCaptureResult(root, settings, refElements);
    },
    ariaSnapshot(rootEl, opts) {
      const target = rootEl || (typeof document !== "undefined" ? document.body || document.documentElement : null);
      if (!opts || !opts.mergeRefs) refElements.clear();
      return buildAriaTree(target, opts, refElements);
    },
    renderAria(tree, opts) {
      const root = tree && typeof tree === "object" && !Array.isArray(tree) && "json" in tree ? tree.json : tree;
      return renderAriaYaml(root, 0, opts);
    },
    ariaRef(refId) {
      return resolveRef(refId);
    },
    refResolve(refId) {
      return resolveRef(refId);
    },
    query(selector) {
      return queryOne(selector, refElements);
    },
    queryAll(selector) {
      return queryAll(selector, refElements);
    },
    fill(el, value) {
      if (!el) return "error: missing element";
      if (el.isContentEditable) return "needsinput";
      const tag = String(el.tagName || "").toUpperCase();
      if (tag !== "INPUT" && tag !== "TEXTAREA") return "needsinput";
      if (typeof el.focus === "function") el.focus();
      setNativeValue(el, String(value ?? ""));
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return "done";
    },
    selectOptions(el, specs) {
      if (!el || String(el.tagName || "").toUpperCase() !== "SELECT") {
        return "error: target is not a <select> element";
      }
      const options = Array.from(el.options || []);
      const list = Array.isArray(specs) ? specs : [];
      const selected = [];
      for (const opt of options) opt.selected = false;
      for (const raw of list) {
        const spec = raw && typeof raw === "object" ? raw : { valueOrLabel: String(raw ?? "") };
        let match = null;
        if (typeof spec.index === "number" && Number.isInteger(spec.index)) {
          match = options[spec.index] || null;
        } else if (spec.value !== undefined) {
          match = options.find((o) => o.value === String(spec.value)) || null;
        } else if (spec.label !== undefined) {
          match = options.find((o) => o.text === String(spec.label) || o.label === String(spec.label)) || null;
        } else if (spec.valueOrLabel !== undefined) {
          const want = String(spec.valueOrLabel);
          match = options.find((o) => o.value === want || o.text === want || o.label === want) || null;
        }
        if (match) {
          match.selected = true;
          selected.push(match.value);
          if (!el.multiple) break;
        }
      }
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return selected;
    },
    domQuiet(minWaitMs = 0, quietMs = 200, maxWaitMs = 1500) {
      const start = Date.now();
      return new Promise((resolve) => {
        let timer = null;
        let maxTimer = null;
        let observer = null;
        const finish = () => {
          if (timer) clearTimeout(timer);
          if (maxTimer) clearTimeout(maxTimer);
          if (observer) observer.disconnect();
          resolve(true);
        };
        const bump = () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            const elapsed = Date.now() - start;
            if (elapsed >= minWaitMs) finish();
            else timer = setTimeout(finish, minWaitMs - elapsed);
          }, Math.max(20, quietMs));
        };
        if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement) {
          observer = new MutationObserver(bump);
          observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
        }
        maxTimer = setTimeout(finish, Math.max(50, maxWaitMs));
        bump();
      });
    },
  };

  return helpers;
}
