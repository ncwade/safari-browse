// High-level DOM action handlers for Safari Browse content script.

import { deepActiveElement, handleDrag, handleKey, handlePointer, insertIntoEditable } from "./input.mjs";

function codedError(code, message) {
  const err = new Error(message);
  err.__sbxCode = code;
  return err;
}

export function hasTarget(payload, refKey = "ref", selKey = "selector") {
  return Boolean(
    (typeof payload[refKey] === "string" && payload[refKey].trim()) ||
      (typeof payload[selKey] === "string" && payload[selKey].trim()),
  );
}

function modMaskFromPayload(mods) {
  if (typeof mods === "number" && Number.isFinite(mods)) return mods;
  if (!Array.isArray(mods)) return 0;
  let mask = 0;
  for (const m of mods) {
    const k = String(m || "").toLowerCase();
    if (k === "alt" || k === "option") mask |= 1;
    else if (k === "ctrl" || k === "control") mask |= 2;
    else if (k === "meta" || k === "cmd" || k === "command") mask |= 4;
    else if (k === "shift") mask |= 8;
  }
  return mask;
}

function isElementVisible(el) {
  if (!el || el.isConnected === false) return false;
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  if (cs && (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") === 0)) {
    return false;
  }
  const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
  return Boolean(r && r.width > 0 && r.height > 0);
}

function decodeBase64ToBytes(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!clean) return new Uint8Array(0);
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function resolveRefEl(helpersObj, refId) {
  if (!refId || typeof refId !== "string") return null;
  if (helpersObj.refElements instanceof Map && helpersObj.refElements.has(refId)) {
    const wr = helpersObj.refElements.get(refId);
    const el = wr && typeof wr.deref === "function" ? wr.deref() : wr;
    if (el && el.isConnected !== false) return el;
  }
  try {
    const el = helpersObj.ariaRef(refId);
    if (el && typeof el === "object") return el;
  } catch {}
  try {
    const el = helpersObj.refResolve(refId);
    if (el && typeof el === "object") return el;
  } catch {}
  return null;
}

function resolveSelectorEl(helpersObj, selector) {
  if (!selector || typeof selector !== "string") return null;
  try {
    const el = helpersObj.query(selector);
    if (el && typeof el === "object") return el;
  } catch {}
  const queryDeep = (root) => {
    if (!root || typeof root.querySelector !== "function") return null;
    try {
      const hit = root.querySelector(selector);
      if (hit) return hit;
    } catch {
      return null;
    }
    if (typeof root.querySelectorAll !== "function") return null;
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) {
        const hit = queryDeep(all[i].shadowRoot);
        if (hit) return hit;
      }
    }
    return null;
  };
  return queryDeep(typeof document !== "undefined" ? document : null);
}

function resolveTargetElement(ensureHelpersObj, payload, refKey = "ref", selKey = "selector") {
  const helpersObj = ensureHelpersObj();
  const refId = typeof payload[refKey] === "string" ? payload[refKey].trim() : "";
  const selector = typeof payload[selKey] === "string" ? payload[selKey].trim() : "";
  let el = null;
  if (refId) {
    el = resolveRefEl(helpersObj, refId);
    if (!el) throw codedError("stale", `ref '${refId}' was not found or is stale; take a new snapshot`);
  } else if (selector) {
    el = resolveSelectorEl(helpersObj, selector);
    if (!el) throw codedError("stale", `selector '${selector}' did not match any element`);
  } else {
    return { el: null, rect: null, x: Number(payload.x || 0), y: Number(payload.y || 0), helpersObj };
  }
  if (typeof el.scrollIntoView === "function") {
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {}
  }
  const rect = typeof el.getBoundingClientRect === "function"
    ? el.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };
  return { el, rect, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, helpersObj };
}

function clickAt(x, y, button = "left", clickCount = 1, modifiers = 0) {
  handlePointer({ kind: "move", x, y, modifiers });
  handlePointer({ kind: "down", x, y, button, clickCount, modifiers });
  handlePointer({ kind: "up", x, y, button, clickCount, modifiers });
}

async function resolveTargetWithWait(ensureHelpersObj, payload, refKey = "ref", selKey = "selector", sharedDeadline = null) {
  const hasRef = typeof payload[refKey] === "string" && payload[refKey].trim().length > 0;
  const rawTimeout = typeof payload.timeoutMs === "number" && Number.isFinite(payload.timeoutMs) ? payload.timeoutMs : 0;
  const waitMs = rawTimeout > 0 ? Math.min(rawTimeout, 30000) : 0;
  if (hasRef || (waitMs <= 0 && sharedDeadline === null) || !hasTarget(payload, refKey, selKey)) {
    return resolveTargetElement(ensureHelpersObj, payload, refKey, selKey);
  }
  const deadline = sharedDeadline !== null ? sharedDeadline : Date.now() + waitMs;
  while (true) {
    try {
      return resolveTargetElement(ensureHelpersObj, payload, refKey, selKey);
    } catch (err) {
      if (!err || (err.__sbxCode !== "stale" && err.__sbxCode !== "not_found")) throw err;
      if (Date.now() >= deadline) {
        throw codedError("not_found", err.message || "element not found before timeout");
      }
      await new Promise((r) => setTimeout(r, Math.min(50, Math.max(10, deadline - Date.now()))));
    }
  }
}

export async function dispatchHighLevelAction(action, payload, ensureHelpersObj) {
  const resolveTarget = (pl, rk, sk) => resolveTargetElement(ensureHelpersObj, pl, rk, sk);
  const resolveTargetTimed = (pl, rk, sk, deadline) =>
    resolveTargetWithWait(ensureHelpersObj, pl, rk, sk, deadline);

  switch (action) {
    case "click": {
      const target = await resolveTargetTimed(payload);
      clickAt(
        target.x,
        target.y,
        typeof payload.button === "string" ? payload.button : "left",
        Number(payload.clickCount || 1),
        modMaskFromPayload(payload.modifiers),
      );
      return {
        ok: true,
        clicked: true,
        x: target.x,
        y: target.y,
        url: typeof location !== "undefined" ? location.href : "",
        title: typeof document !== "undefined" ? document.title || "" : "",
      };
    }

    case "hover": {
      const target = resolveTarget(payload);
      handlePointer({ kind: "move", x: target.x, y: target.y });
      return { ok: true, x: target.x, y: target.y };
    }

    case "fill": {
      const batchDeadline =
        typeof payload.timeoutMs === "number" && Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0
          ? Date.now() + Math.min(payload.timeoutMs, 30000)
          : null;
      const applySingle = async (item) => {
        const hasItemTimeout = item.timeoutMs !== undefined;
        const target = await resolveTargetTimed(
          hasItemTimeout ? item : { ...item, timeoutMs: payload.timeoutMs },
          "ref",
          "selector",
          hasItemTimeout ? null : batchDeadline,
        );
        if (!target.el) throw codedError("protocol", "fill requires 'ref' or 'selector'");
        const el = target.el;
        if (el.disabled === true || el.getAttribute?.("aria-disabled") === "true") {
          throw codedError("refused", "cannot fill a disabled element");
        }
        if (typeof item.checked === "boolean") {
          if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
            if (Boolean(el.checked) !== item.checked) {
              el.checked = item.checked;
              el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
              el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            }
          } else if ((el.getAttribute?.("aria-checked") === "true") !== item.checked) {
            clickAt(target.x, target.y);
          }
          return { ok: true, checked: item.checked };
        }
        if (el.readOnly === true || el.hasAttribute?.("readonly")) {
          throw codedError("refused", "cannot fill a read-only element");
        }
        const tag = String(el.tagName || "").toUpperCase();
        if (tag !== "INPUT" && tag !== "TEXTAREA" && !el.isContentEditable) {
          throw codedError("unsupported", `element <${tag.toLowerCase()}> is not editable`);
        }
        const value = typeof item.value === "string" ? item.value : String(item.value ?? "");
        const clear = item.clear !== false;
        let filledViaHelper = false;
        if (clear) {
          try {
            const res = target.helpersObj.fill(el, value);
            if (res === "done") filledViaHelper = true;
            else if (typeof res === "string" && res.startsWith("error:")) {
              throw codedError("unsupported", res);
            }
          } catch (err) {
            if (err && typeof err.__sbxCode === "string") throw err;
          }
        }
        if (!filledViaHelper) {
          if (typeof el.focus === "function") el.focus();
          if (tag === "INPUT" || tag === "TEXTAREA") {
            if (clear && "value" in el) {
              el.value = "";
              el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            } else if (!clear && typeof el.setSelectionRange === "function" && typeof el.value === "string") {
              try {
                const end = el.value.length;
                el.setSelectionRange(end, end);
              } catch {}
            }
          }
          const out = insertIntoEditable(el, value);
          if (!out.ok) throw codedError(out.code || "unsupported", out.reason || "fill failed");
        }
        return { ok: true, filled: true };
      };
      if (Array.isArray(payload.fields)) {
        const results = [];
        for (const field of payload.fields) {
          if (!field || typeof field !== "object") {
            throw codedError("protocol", "fill fields entries must be objects");
          }
          results.push(await applySingle(field));
        }
        return { ok: true, filled: true, count: results.length, results };
      }
      return applySingle(payload);
    }

    case "type": {
      let el = deepActiveElement();
      if (hasTarget(payload)) {
        el = resolveTarget(payload).el;
        if (el && typeof el.focus === "function") el.focus();
      }
      const text = payload.text !== undefined && payload.text !== null ? String(payload.text) : "";
      const rawDelay = typeof payload.delayMs === "number" && Number.isFinite(payload.delayMs) ? payload.delayMs : 0;
      const delayMs = rawDelay > 0 ? Math.min(rawDelay, 1000) : 0;
      if (delayMs > 0 && text.length > 0) {
        const maxTotalMs = 25000;
        const deadline = Date.now() + maxTotalMs;
        const chars = Array.from(text);
        for (let i = 0; i < chars.length; i++) {
          const out = insertIntoEditable(el, chars[i]);
          if (!out.ok) throw codedError(out.code || "unsupported", out.reason || "type failed");
          if (i + 1 < chars.length) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              throw codedError("timeout", `type exceeded ${maxTotalMs}ms total delay budget`);
            }
            await new Promise((r) => setTimeout(r, Math.min(delayMs, remaining)));
          }
        }
      } else {
        const out = insertIntoEditable(el, text);
        if (!out.ok) throw codedError(out.code || "unsupported", out.reason || "type failed");
      }
      if (payload.submit) {
        const downOut = handleKey({ key: "Enter", modifiers: 0, down: true });
        if (!downOut.ok) throw codedError(downOut.code || "unsupported", downOut.reason || "submit failed");
        handleKey({ key: "Enter", modifiers: 0, down: false });
      }
      return { ok: true, typed: true };
    }

    case "press": {
      if (hasTarget(payload)) {
        const target = resolveTarget(payload);
        if (target.el && typeof target.el.focus === "function") target.el.focus();
      }
      const rawKey = typeof payload.key === "string" ? payload.key : "";
      let keyName = rawKey;
      let modMask = modMaskFromPayload(payload.modifiers);
      if (rawKey.includes("+")) {
        const parts = rawKey.split("+").map((p) => p.trim()).filter(Boolean);
        if (parts.length > 1) {
          keyName = parts.pop();
          modMask |= modMaskFromPayload(parts);
        }
      }
      const downOut = handleKey({ key: keyName, modifiers: modMask, down: true });
      if (!downOut.ok) throw codedError(downOut.code || "unsupported", downOut.reason || "key input failed");
      handleKey({ key: keyName, modifiers: modMask, down: false });
      return { ok: true, pressed: rawKey };
    }

    case "select": {
      const target = resolveTarget(payload);
      if (!target.el || target.el.tagName !== "SELECT") {
        throw codedError("protocol", "select requires a <select> target");
      }
      const rawVals = Array.isArray(payload.values)
        ? payload.values.map(String)
        : payload.value !== undefined
          ? [String(payload.value)]
          : [];
      const optSpecs = rawVals.map((v) => ({ valueOrLabel: v }));
      const selRes = target.helpersObj.selectOptions(target.el, optSpecs);
      if (selRes && typeof selRes === "string" && selRes.startsWith("error:")) {
        throw codedError("stale", selRes);
      }
      return { ok: true, values: rawVals, selected: Array.isArray(selRes) ? selRes : rawVals };
    }

    case "scroll": {
      const dir = typeof payload.direction === "string" ? payload.direction.toLowerCase() : "";
      const amount = Number(payload.amount || 500);
      let dx = Number(payload.deltaX || 0);
      let dy = Number(payload.deltaY || 0);
      const scrollEl = hasTarget(payload) ? resolveTarget(payload).el : null;
      const isEdge = dx === 0 && dy === 0 && (dir === "top" || dir === "bottom");
      if (isEdge) {
        if (scrollEl && typeof scrollEl.scrollTo === "function") {
          const y = dir === "top" ? 0 : (scrollEl.scrollHeight || 0);
          scrollEl.scrollTo(scrollEl.scrollLeft || 0, y);
        } else if (scrollEl && "scrollTop" in scrollEl) {
          scrollEl.scrollTop = dir === "top" ? 0 : (scrollEl.scrollHeight || 0);
        } else {
          const de = typeof document !== "undefined" ? document.documentElement : null;
          const body = typeof document !== "undefined" ? document.body : null;
          const se = (typeof document !== "undefined" ? document.scrollingElement : null) || de;
          const maxH = Math.max(se?.scrollHeight || 0, de?.scrollHeight || 0, body?.scrollHeight || 0);
          const y = dir === "top" ? 0 : maxH;
          if (typeof window.scrollTo === "function") window.scrollTo(window.scrollX || 0, y);
          else window.scrollBy(0, y - (window.scrollY || 0));
        }
      } else {
        if (dx === 0 && dy === 0) {
          if (dir === "up") dy = -amount;
          else if (dir === "left") dx = -amount;
          else if (dir === "right") dx = amount;
          else dy = amount;
        }
        if (scrollEl && typeof scrollEl.scrollBy === "function") scrollEl.scrollBy(dx, dy);
        else window.scrollBy(dx, dy);
      }
      return { ok: true, scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 };
    }

    case "wait_for": {
      const timeoutMs = Number(payload.timeoutMs ?? 10000);
      const deadline = Date.now() + Math.max(0, timeoutMs);
      const text = typeof payload.text === "string" ? payload.text : "";
      const selector = typeof payload.selector === "string" ? payload.selector : "";
      const refId = typeof payload.ref === "string" ? payload.ref : "";
      const urlSub = typeof payload.url === "string" ? payload.url : "";
      let urlRegex = null;
      if (typeof payload.urlRegex === "string" && payload.urlRegex) {
        try {
          urlRegex = new RegExp(payload.urlRegex);
        } catch (err) {
          throw codedError("protocol", `invalid urlRegex: ${err && err.message ? err.message : String(err)}`);
        }
      }
      const loadCond = payload.load;
      const state = typeof payload.state === "string" ? payload.state.toLowerCase() : "visible";
      const helpersObj = ensureHelpersObj();

      const check = () => {
        const href = typeof location !== "undefined" ? location.href : "";
        if (urlSub && !href.includes(urlSub)) return false;
        if (urlRegex && !urlRegex.test(href)) return false;
        if (loadCond !== undefined && loadCond !== false && loadCond !== null) {
          const rs = typeof document !== "undefined" ? document.readyState : "complete";
          if (loadCond === "domcontentloaded") {
            if (rs !== "interactive" && rs !== "complete") return false;
          } else if (rs !== "complete") {
            return false;
          }
        }
        if (text) {
          const bodyText = document.body ? document.body.innerText || document.body.textContent || "" : "";
          const found = bodyText.includes(text);
          if (state === "hidden" || state === "detached") return !found;
          if (!found) return false;
        }
        if (refId || selector) {
          const el = refId ? resolveRefEl(helpersObj, refId) : resolveSelectorEl(helpersObj, selector);
          if (state === "detached") return !el;
          if (state === "hidden") return !el || !isElementVisible(el);
          if (state === "attached") return Boolean(el);
          return Boolean(el && isElementVisible(el));
        }
        return true;
      };

      while (!check()) {
        if (Date.now() >= deadline) throw codedError("timeout", `wait_for timed out after ${timeoutMs} ms`);
        await new Promise((r) => setTimeout(r, 100));
      }
      if (state === "networkidle") {
        const remaining = Math.max(0, deadline - Date.now());
        const quietMs = Math.min(500, Math.max(50, remaining));
        await Promise.resolve(helpersObj.domQuiet(0, quietMs, Math.max(quietMs, remaining)));
      }
      return { ok: true, url: typeof location !== "undefined" ? location.href : "" };
    }

    case "upload": {
      const target = resolveTarget(payload);
      if (!target.el || target.el.tagName !== "INPUT" || String(target.el.type || "").toLowerCase() !== "file") {
        throw codedError("unsupported", "upload target must be an <input type=\"file\"> element (native file-chooser buttons are unsupported in Safari)");
      }
      const files = Array.isArray(payload.files) ? payload.files : [];
      if (files.length === 0) throw codedError("protocol", "upload requires at least one file");
      if (files.length > 1 && !target.el.multiple) {
        throw codedError("refused", "upload target does not have the 'multiple' attribute; cannot upload multiple files");
      }
      const dt = new DataTransfer();
      for (const f of files) {
        dt.items.add(
          new File([decodeBase64ToBytes(f.base64 || "")], String(f.name || "upload.bin"), {
            type: String(f.mimeType || f.type || "application/octet-stream"),
          }),
        );
      }
      target.el.files = dt.files;
      target.el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      target.el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return { ok: true, count: dt.files.length };
    }

    case "drag": {
      const helpersObj = ensureHelpersObj();
      const resolveStringEndpoint = (raw) => {
        const trimmed = raw.trim();
        const byRef = resolveRefEl(helpersObj, trimmed);
        if (byRef) return { ref: trimmed };
        const bySel = resolveSelectorEl(helpersObj, trimmed);
        if (bySel) return { selector: trimmed };
        throw codedError("stale", `drag target '${trimmed}' did not match any ref or selector`);
      };
      const fromObj = payload.from && typeof payload.from === "object" ? payload.from : null;
      const toObj = payload.to && typeof payload.to === "object" ? payload.to : null;
      const fromStr = typeof payload.from === "string" && payload.from.trim() ? payload.from : null;
      const toStr = typeof payload.to === "string" && payload.to.trim() ? payload.to : null;
      let fromRef = payload.fromRef || (fromObj && fromObj.ref) || undefined;
      let fromSelector = (fromObj && fromObj.selector) || undefined;
      let toRef = payload.toRef || (toObj && toObj.ref) || undefined;
      let toSelector = (toObj && toObj.selector) || undefined;
      if (!fromRef && !fromSelector && fromStr) {
        const resolved = resolveStringEndpoint(fromStr);
        fromRef = resolved.ref;
        fromSelector = resolved.selector;
      }
      if (!toRef && !toSelector && toStr) {
        const resolved = resolveStringEndpoint(toStr);
        toRef = resolved.ref;
        toSelector = resolved.selector;
      }
      const dragPayload = {
        ...payload,
        fromX: Number(payload.fromX ?? (fromObj && fromObj.x) ?? 0),
        fromY: Number(payload.fromY ?? (fromObj && fromObj.y) ?? 0),
        toX: Number(payload.toX ?? (toObj && toObj.x) ?? 0),
        toY: Number(payload.toY ?? (toObj && toObj.y) ?? 0),
      };
      if (fromRef || fromSelector) {
        const fromT = resolveTarget({ ref: fromRef, selector: fromSelector });
        dragPayload.fromX = fromT.x;
        dragPayload.fromY = fromT.y;
      }
      if (toRef || toSelector) {
        const toT = resolveTarget({ ref: toRef, selector: toSelector });
        dragPayload.toX = toT.x;
        dragPayload.toY = toT.y;
      }
      return handleDrag(dragPayload);
    }

    case "markEvalTarget": {
      const target = resolveTarget(payload);
      if (!target.el) throw codedError("not_found", "markEvalTarget could not resolve target element");
      const markerId = typeof payload.markerId === "string" ? payload.markerId : "";
      if (!markerId) throw codedError("protocol", "markEvalTarget requires markerId");
      target.el.setAttribute("data-sbx-eval-target", markerId);
      return { ok: true, marked: true, markerId };
    }

    default:
      return undefined;
  }
}
