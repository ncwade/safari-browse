// Honest synthetic pointer, keyboard, editable text insertion, and drag input engine for Safari/WebKit.
// Tracks press target and drag state so non-draggable drag fallback never fires stray clicks on the drop target,
// handles WebKit email/number inputs (where selectionStart/selectionEnd can be null or throw),
// supports Shift+Enter newlines and modifier flags, and checks beforeinput/execCommand outcomes.

let lastHoverEl = null;
let lastClientX = null;
let lastClientY = null;
let buttonsMask = 0;
let pressedTarget = null;
let pressedButton = null;
let dragging = false;
let selectAllTarget = null;

/** Text-entry `<input>` types edited through the native value setter + post-write verification pipeline. */
const TEXT_INPUT_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "password",
  "email",
  "number",
]);

function modFlags(bits) {
  const b = typeof bits === "number" ? bits : 0;
  return {
    altKey: (b & 1) !== 0,
    ctrlKey: (b & 2) !== 0,
    metaKey: (b & 4) !== 0,
    shiftKey: (b & 8) !== 0,
  };
}

const BUTTON_INDEX = { __proto__: null, left: 0, middle: 1, right: 2, back: 3, forward: 4 };
const BUTTON_BIT = { __proto__: null, left: 1, right: 2, middle: 4, back: 8, forward: 16 };
const KEY_CODES = {
  __proto__: null,
  Enter: 13,
  Tab: 9,
  Backspace: 8,
  Escape: 27,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  " ": 32,
};

const buttonIndex = (name) => BUTTON_INDEX[name] ?? 0;
const buttonBit = (name) => BUTTON_BIT[name] ?? 0;

function isInstance(value, ctor) {
  return typeof ctor === "function" && value instanceof ctor;
}

function focusableAncestor(el) {
  let cur = el;
  while (cur && cur.nodeType === 1) {
    if (
      isInstance(cur, globalThis.HTMLInputElement) ||
      isInstance(cur, globalThis.HTMLTextAreaElement) ||
      isInstance(cur, globalThis.HTMLSelectElement) ||
      isInstance(cur, globalThis.HTMLButtonElement) ||
      isInstance(cur, globalThis.HTMLAnchorElement) ||
      cur.isContentEditable ||
      (typeof cur.tabIndex === "number" && cur.tabIndex >= 0)
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function hitElement(x, y) {
  if (typeof document === "undefined") return null;
  let el =
    typeof document.elementFromPoint === "function"
      ? document.elementFromPoint(x, y)
      : null;
  let guard = 0;
  while (
    el &&
    el.shadowRoot &&
    typeof el.shadowRoot.elementFromPoint === "function" &&
    guard++ < 16
  ) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el || document.body || document.documentElement;
}

export function deepActiveElement() {
  if (typeof document === "undefined") return null;
  let el = document.activeElement;
  const seen = new Set();
  while (el && !seen.has(el)) {
    seen.add(el);
    const next = el.shadowRoot && el.shadowRoot.activeElement ? el.shadowRoot.activeElement : null;
    if (!next) break;
    el = next;
  }
  return el || document.body || document.documentElement;
}

function isTextInput(target) {
  if (!target) return false;
  if (isInstance(target, globalThis.HTMLTextAreaElement)) {
    return !target.disabled && !target.readOnly;
  }
  if (isInstance(target, globalThis.HTMLInputElement)) {
    if (target.disabled || target.readOnly) return false;
    const t = String(target.type || "text").toLowerCase();
    return TEXT_INPUT_TYPES.has(t);
  }
  return false;
}

function isEditableElement(target) {
  if (!target) return false;
  if (isTextInput(target)) return true;
  if (
    isInstance(target, globalThis.HTMLInputElement) ||
    isInstance(target, globalThis.HTMLTextAreaElement)
  ) {
    return false;
  }
  return Boolean(target.isContentEditable || target.contentEditable === "true");
}

function selectionRange(target, prev) {
  try {
    const start = target.selectionStart;
    const end = target.selectionEnd;
    if (
      typeof start === "number" &&
      typeof end === "number" &&
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      end >= start
    ) {
      return {
        start: Math.min(start, prev.length),
        end: Math.min(end, prev.length),
        hasSelection: true,
      };
    }
  } catch {}
  // WebKit returns null / throws on email & number inputs.
  return selectAllTarget === target
    ? { start: 0, end: prev.length, hasSelection: false }
    : { start: prev.length, end: prev.length, hasSelection: false };
}

function setNativeControlValue(target, nextValue) {
  const proto = isInstance(target, globalThis.HTMLTextAreaElement)
    ? globalThis.HTMLTextAreaElement && globalThis.HTMLTextAreaElement.prototype
    : globalThis.HTMLInputElement && globalThis.HTMLInputElement.prototype;
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : undefined;
  const setter = desc && desc.set;
  if (typeof setter === "function") {
    setter.call(target, nextValue);
  } else {
    target.value = nextValue;
  }
}

function makeInputEvent(type, init) {
  if (typeof globalThis.InputEvent === "function") {
    return new globalThis.InputEvent(type, init);
  }
  if (typeof globalThis.Event === "function") {
    const ev = new globalThis.Event(type, {
      bubbles: Boolean(init.bubbles),
      cancelable: Boolean(init.cancelable),
      composed: Boolean(init.composed),
    });
    ev.data = init.data ?? null;
    ev.inputType = init.inputType ?? "";
    return ev;
  }
  return { type, ...init };
}

function makeMouseEvent(type, init) {
  if (typeof globalThis.MouseEvent === "function") {
    return new globalThis.MouseEvent(type, init);
  }
  return new globalThis.Event(type, init);
}

function makePointerEvent(type, init) {
  if (typeof globalThis.PointerEvent === "function") {
    return new globalThis.PointerEvent(type, init);
  }
  return makeMouseEvent(type, init);
}

function applyTextControlEdit(target, inputType, data, plan) {
  if (!isTextInput(target)) {
    return {
      ok: false,
      code: "unsupported",
      reason: "control does not support synthetic text editing",
    };
  }
  const bi = makeInputEvent("beforeinput", {
    ...(data !== null ? { data } : {}),
    inputType,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  if (!target.dispatchEvent(bi)) {
    return { ok: false, code: "refused", reason: `${inputType} cancelled by beforeinput` };
  }
  if (!isTextInput(target)) {
    selectAllTarget = null;
    return {
      ok: false,
      code: "refused",
      reason: `${inputType} blocked because control became non-editable`,
    };
  }
  const prev = target.value ?? "";
  const { start, end, hasSelection } = selectionRange(target, prev);
  selectAllTarget = null;
  const { rangeStart, rangeEnd, replacement } = plan(prev, start, end);
  const nextValue = prev.slice(0, rangeStart) + replacement + prev.slice(rangeEnd);
  if (nextValue === prev) {
    return { ok: true };
  }
  try {
    setNativeControlValue(target, nextValue);
  } catch {
    return { ok: false, code: "unsupported", reason: `control rejected ${inputType}` };
  }
  if (target.value !== nextValue) {
    // Browser sanitized, truncated, or rejected the mutation: revert to prev and fail honestly.
    try {
      setNativeControlValue(target, prev);
    } catch {}
    return {
      ok: false,
      code: "unsupported",
      reason: `control value did not match intended ${inputType}`,
    };
  }
  if (hasSelection) {
    const caret = rangeStart + replacement.length;
    try {
      if (typeof target.setSelectionRange === "function") {
        target.setSelectionRange(caret, caret);
      }
    } catch {}
  }
  target.dispatchEvent(
    makeInputEvent("input", {
      ...(data !== null ? { data } : {}),
      inputType,
      bubbles: true,
      composed: true,
    }),
  );
  return { ok: true };
}

function scrollNearest(el, dx, dy) {
  let cur = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = typeof getComputedStyle === "function" ? getComputedStyle(cur) : null;
    if (style) {
      const canY =
        dy !== 0 &&
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        cur.scrollHeight > cur.clientHeight;
      const canX =
        dx !== 0 &&
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        cur.scrollWidth > cur.clientWidth;
      if (canX || canY) {
        if (typeof cur.scrollBy === "function") cur.scrollBy(dx, dy);
        else {
          cur.scrollLeft += dx;
          cur.scrollTop += dy;
        }
        return;
      }
    }
    cur = cur.parentElement;
  }
  if (typeof window !== "undefined" && typeof window.scrollBy === "function") {
    window.scrollBy(dx, dy);
  }
}

function chromeOffsetFor(win) {
  const outerW = Number(win.outerWidth) || 0;
  const innerW = Number(win.innerWidth) || 0;
  const outerH = Number(win.outerHeight) || 0;
  const innerH = Number(win.innerHeight) || 0;
  const chromeX = Math.max(0, (outerW - innerW) / 2);
  const chromeY = Math.max(0, outerH - innerH - chromeX);
  return { dx: Math.round(chromeX), dy: Math.round(chromeY) };
}

function screenCoordsFor(x, y, explicitX, explicitY) {
  if (
    typeof explicitX === "number" &&
    Number.isFinite(explicitX) &&
    typeof explicitY === "number" &&
    Number.isFinite(explicitY)
  ) {
    return { screenX: Math.round(explicitX), screenY: Math.round(explicitY) };
  }
  if (typeof window === "undefined") {
    return { screenX: Math.round(x), screenY: Math.round(y) };
  }
  let cur = window;
  let offsetX = 0;
  let offsetY = 0;
  let reachedTop = true;
  for (let depth = 0; depth < 16; depth++) {
    let parent = null;
    try {
      parent = cur.parent ?? null;
    } catch {
      reachedTop = false;
      break;
    }
    if (!parent || parent === cur) break;
    try {
      const frameEl = cur.frameElement;
      if (!frameEl || typeof frameEl.getBoundingClientRect !== "function") {
        reachedTop = false;
        break;
      }
      const rect = frameEl.getBoundingClientRect();
      const parentCs =
        typeof parent.getComputedStyle === "function" ? parent.getComputedStyle(frameEl) : null;
      const borderLeft = parentCs
        ? parseFloat(parentCs.borderLeftWidth) || 0
        : frameEl.clientLeft || 0;
      const borderTop = parentCs
        ? parseFloat(parentCs.borderTopWidth) || 0
        : frameEl.clientTop || 0;
      const padLeft = parentCs ? parseFloat(parentCs.paddingLeft) || 0 : 0;
      const padTop = parentCs ? parseFloat(parentCs.paddingTop) || 0 : 0;
      offsetX += rect.left + borderLeft + padLeft;
      offsetY += rect.top + borderTop + padTop;
      void parent.innerWidth;
      cur = parent;
    } catch {
      reachedTop = false;
      break;
    }
  }
  if (!reachedTop) {
    return {
      screenX: Math.round((Number(window.screenX) || 0) + offsetX + x),
      screenY: Math.round((Number(window.screenY) || 0) + offsetY + y),
    };
  }
  const chrome = chromeOffsetFor(cur);
  return {
    screenX: Math.round((Number(cur.screenX) || 0) + chrome.dx + offsetX + x),
    screenY: Math.round((Number(cur.screenY) || 0) + chrome.dy + offsetY + y),
  };
}

export function resetInputState() {
  lastHoverEl = null;
  lastClientX = null;
  lastClientY = null;
  buttonsMask = 0;
  pressedTarget = null;
  pressedButton = null;
  dragging = false;
  selectAllTarget = null;
}

export function handlePointer(p) {
  const el = hitElement(p.x, p.y);
  if (!el) return { iframe: null };
  const mods = modFlags(p.modifiers);
  const { screenX, screenY } = screenCoordsFor(p.x, p.y, p.screenX, p.screenY);
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: typeof window !== "undefined" ? window : undefined,
    clientX: p.x,
    clientY: p.y,
    screenX,
    screenY,
    ...mods,
  };

  if (p.kind === "move") {
    const movementX = lastClientX === null ? 0 : Math.round(p.x - lastClientX);
    const movementY = lastClientY === null ? 0 : Math.round(p.y - lastClientY);
    lastClientX = p.x;
    lastClientY = p.y;
    const pressure = buttonsMask ? 0.5 : 0;
    const hoverPtr = {
      ...base,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      button: -1,
      buttons: buttonsMask,
      pressure,
    };
    if (lastHoverEl && lastHoverEl !== el) {
      try {
        lastHoverEl.dispatchEvent(makePointerEvent("pointerout", hoverPtr));
        lastHoverEl.dispatchEvent(makeMouseEvent("mouseout", { ...base, buttons: buttonsMask }));
        lastHoverEl.dispatchEvent(makePointerEvent("pointerleave", { ...hoverPtr, bubbles: false }));
        lastHoverEl.dispatchEvent(
          makeMouseEvent("mouseleave", { ...base, bubbles: false, buttons: buttonsMask }),
        );
      } catch {}
    }
    if (el !== lastHoverEl) {
      el.dispatchEvent(makePointerEvent("pointerover", hoverPtr));
      el.dispatchEvent(makeMouseEvent("mouseover", { ...base, buttons: buttonsMask }));
      el.dispatchEvent(makePointerEvent("pointerenter", { ...hoverPtr, bubbles: false }));
      el.dispatchEvent(
        makeMouseEvent("mouseenter", { ...base, bubbles: false, buttons: buttonsMask }),
      );
      lastHoverEl = el;
    }
    el.dispatchEvent(makePointerEvent("pointermove", { ...hoverPtr, movementX, movementY }));
    el.dispatchEvent(
      makeMouseEvent("mousemove", { ...base, buttons: buttonsMask, movementX, movementY }),
    );
    return { ok: true };
  }

  if (p.kind === "down") {
    selectAllTarget = null;
    const btn = buttonIndex(p.button);
    buttonsMask |= buttonBit(p.button);
    pressedTarget = el;
    pressedButton = btn;
    const detail = p.clickCount || 1;
    el.dispatchEvent(
      makePointerEvent("pointerdown", {
        ...base,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: btn,
        buttons: buttonsMask,
        pressure: 0.5,
      }),
    );
    const md = makeMouseEvent("mousedown", { ...base, button: btn, buttons: buttonsMask, detail });
    if (el.dispatchEvent(md)) {
      const focusTarget = focusableAncestor(el);
      if (focusTarget && typeof focusTarget.focus === "function") {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch {
          try {
            focusTarget.focus();
          } catch {}
        }
      }
    }
    return { ok: true };
  }

  if (p.kind === "up") {
    const btn = buttonIndex(p.button);
    buttonsMask &= ~buttonBit(p.button);
    const detail = p.clickCount || 1;
    const samePress = pressedTarget === el && pressedButton === btn;
    pressedTarget = null;
    pressedButton = null;
    el.dispatchEvent(
      makePointerEvent("pointerup", {
        ...base,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: btn,
        buttons: buttonsMask,
        pressure: 0,
      }),
    );
    el.dispatchEvent(makeMouseEvent("mouseup", { ...base, button: btn, buttons: buttonsMask, detail }));
    if (btn === 0) {
      if (!dragging && !p.suppressClick && samePress) {
        el.dispatchEvent(makeMouseEvent("click", { ...base, button: 0, buttons: buttonsMask, detail }));
        if (detail === 2) {
          el.dispatchEvent(
            makeMouseEvent("dblclick", { ...base, button: 0, buttons: buttonsMask, detail: 2 }),
          );
        }
      }
    } else if (btn === 2 && !dragging && !p.suppressClick) {
      el.dispatchEvent(
        makeMouseEvent("contextmenu", { ...base, button: 2, buttons: buttonsMask }),
      );
    }
    return { ok: true };
  }

  if (p.kind === "wheel") {
    const WheelCtor = typeof globalThis.WheelEvent === "function" ? globalThis.WheelEvent : null;
    const we = WheelCtor
      ? new WheelCtor("wheel", {
          ...base,
          deltaX: p.deltaX || 0,
          deltaY: p.deltaY || 0,
          deltaMode: 0,
        })
      : makeMouseEvent("wheel", { ...base });
    if (el.dispatchEvent(we)) scrollNearest(el, p.deltaX || 0, p.deltaY || 0);
    return { ok: true };
  }
  return { ok: true };
}

const keyCodeFor = (key) =>
  KEY_CODES[key] ?? (key && key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

export function insertIntoEditable(target, text) {
  if (selectAllTarget && selectAllTarget !== target) {
    selectAllTarget = null;
  }
  if (!isEditableElement(target)) {
    return { ok: false, code: "unsupported", reason: "focused element is not editable" };
  }
  if (isTextInput(target)) {
    return applyTextControlEdit(target, "insertText", text, (_prev, start, end) => ({
      rangeStart: start,
      rangeEnd: end,
      replacement: text,
    }));
  }
  const bi = makeInputEvent("beforeinput", {
    data: text,
    inputType: "insertText",
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  if (!target.dispatchEvent(bi)) {
    return { ok: false, code: "refused", reason: "text insertion cancelled by beforeinput" };
  }
  if (typeof document.execCommand !== "function") {
    return { ok: false, code: "unsupported", reason: "contentEditable insertText unavailable" };
  }
  try {
    const applied = document.execCommand("insertText", false, text);
    if (!applied) {
      return { ok: false, code: "unsupported", reason: "contentEditable insertText returned false" };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, code: "unsupported", reason: `contentEditable insertText failed: ${String(err)}` };
  }
}

export function handleKey(k) {
  const target = deepActiveElement();
  if (!target) return { ok: true };
  if (selectAllTarget && selectAllTarget !== target) {
    selectAllTarget = null;
  }
  const mods = modFlags(k.modifiers);
  const kc = keyCodeFor(k.key);
  const init = {
    key: k.key,
    code: k.code || "",
    keyCode: kc,
    which: kc,
    bubbles: true,
    cancelable: true,
    composed: true,
    ...mods,
  };
  const KeyCtor = typeof globalThis.KeyboardEvent === "function" ? globalThis.KeyboardEvent : globalThis.Event;
  if (!k.down) {
    target.dispatchEvent(new KeyCtor("keyup", init));
    return { ok: true };
  }
  if (!target.dispatchEvent(new KeyCtor("keydown", init))) return { ok: true };

  if (k.key === "Tab") {
    selectAllTarget = null;
    return {
      ok: false,
      code: "unsupported",
      reason: "Tab focus traversal requires native browser input",
    };
  }

  if ((mods.metaKey || mods.ctrlKey) && (k.key === "a" || k.key === "A")) {
    if (
      isInstance(target, globalThis.HTMLInputElement) ||
      isInstance(target, globalThis.HTMLTextAreaElement)
    ) {
      if (!isTextInput(target)) {
        return { ok: false, code: "unsupported", reason: "control does not support text selection" };
      }
      if (typeof target.select === "function") {
        try {
          target.select();
        } catch {}
      }
      selectAllTarget = selectionRange(target, target.value ?? "").hasSelection ? null : target;
      return { ok: true };
    }
    if (target.isContentEditable || target.contentEditable === "true") {
      if (typeof document.createRange === "function" && typeof window.getSelection === "function") {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    }
    return { ok: true };
  }

  if (k.key === "Backspace" || k.key === "Delete") {
    const isBack = k.key === "Backspace";
    if (isInstance(target, globalThis.HTMLInputElement) || isInstance(target, globalThis.HTMLTextAreaElement)) {
      if (target.disabled || target.readOnly) {
        return { ok: false, code: "unsupported", reason: "control is disabled or read-only" };
      }
      return applyTextControlEdit(
        target,
        isBack ? "deleteContentBackward" : "deleteContentForward",
        null,
        isBack
          ? (_prev, start, end) => ({ rangeStart: end > start ? start : Math.max(0, start - 1), rangeEnd: end, replacement: "" })
          : (prev, start, end) => ({ rangeStart: start, rangeEnd: end > start ? end : Math.min(prev.length, start + 1), replacement: "" }),
      );
    }
    if (target.isContentEditable || target.contentEditable === "true") {
      const cmd = isBack ? "delete" : "forwardDelete";
      try {
        if (typeof document.execCommand !== "function" || !document.execCommand(cmd, false)) {
          return { ok: false, code: "unsupported", reason: `contentEditable ${cmd} failed` };
        }
      } catch (err) {
        return { ok: false, code: "unsupported", reason: `contentEditable ${cmd} failed: ${String(err)}` };
      }
    }
    return { ok: true };
  }

  if (k.key === "Enter") {
    selectAllTarget = null;
    if (
      isInstance(target, globalThis.HTMLButtonElement) ||
      isInstance(target, globalThis.HTMLAnchorElement)
    ) {
      target.dispatchEvent(
        makeMouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: typeof window !== "undefined" ? window : undefined,
          detail: 1,
          ...mods,
        }),
      );
    } else if (isInstance(target, globalThis.HTMLTextAreaElement)) {
      return insertIntoEditable(target, "\n");
    } else if (target.isContentEditable || target.contentEditable === "true") {
      if (typeof document.execCommand === "function") {
        const cmd = mods.shiftKey ? "insertLineBreak" : "insertParagraph";
        const bi = makeInputEvent("beforeinput", {
          inputType: mods.shiftKey ? "insertLineBreak" : "insertParagraph",
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        if (!target.dispatchEvent(bi)) {
          return { ok: false, code: "refused", reason: `${cmd} cancelled by beforeinput` };
        }
        try {
          const applied = document.execCommand(cmd, false);
          if (!applied) {
            return insertIntoEditable(target, "\n");
          }
          return { ok: true };
        } catch {
          return insertIntoEditable(target, "\n");
        }
      }
      return insertIntoEditable(target, "\n");
    } else if (isInstance(target, globalThis.HTMLInputElement) && target.form && !mods.shiftKey) {
      try {
        target.form.requestSubmit();
      } catch {}
    }
    return { ok: true };
  }

  if (
    k.key === "ArrowLeft" ||
    k.key === "ArrowRight" ||
    k.key === "ArrowUp" ||
    k.key === "ArrowDown" ||
    k.key === "Home" ||
    k.key === "End" ||
    k.key === "Escape"
  ) {
    selectAllTarget = null;
  }

  if (k.text && k.text.length > 0 && !mods.ctrlKey && !mods.metaKey && !mods.altKey) {
    if (isEditableElement(target)) {
      return insertIntoEditable(target, k.text);
    }
    if (isInstance(target, globalThis.HTMLTextAreaElement)) {
      return { ok: false, code: "unsupported", reason: "control is disabled or read-only" };
    }
    if (isInstance(target, globalThis.HTMLInputElement)) {
      const t = String(target.type || "text").toLowerCase();
      if (target.disabled || target.readOnly || TEXT_INPUT_TYPES.has(t)) {
        return { ok: false, code: "unsupported", reason: "control is disabled or read-only" };
      }
      if (
        t !== "button" &&
        t !== "submit" &&
        t !== "reset" &&
        t !== "checkbox" &&
        t !== "radio" &&
        t !== "image"
      ) {
        return {
          ok: false,
          code: "unsupported",
          reason: "control does not support synthetic text editing",
        };
      }
    }
  }
  return { ok: true };
}

export function handleDrag(d) {
  const src = hitElement(d.fromX, d.fromY);
  const dst = hitElement(d.toX, d.toY);
  if (!src) return { outcome: "not_draggable" };
  let draggable = src;
  while (draggable && draggable !== document.documentElement && !draggable.draggable) {
    draggable = draggable.parentElement;
  }
  if (!draggable || !draggable.draggable) {
    const hasFrameOrigin =
      typeof d.frameScreenX === "number" &&
      Number.isFinite(d.frameScreenX) &&
      typeof d.frameScreenY === "number" &&
      Number.isFinite(d.frameScreenY);
    const pt = (x, y) =>
      hasFrameOrigin
        ? { x, y, screenX: d.frameScreenX + x, screenY: d.frameScreenY + y }
        : { x, y };
    dragging = true;
    try {
      handlePointer({ kind: "move", ...pt(d.fromX, d.fromY), modifiers: d.modifiers });
      handlePointer({
        kind: "down",
        ...pt(d.fromX, d.fromY),
        button: "left",
        clickCount: 1,
        modifiers: d.modifiers,
      });
      let moveSteps = [];
      if (Array.isArray(d.steps)) {
        moveSteps = d.steps;
      } else if (typeof d.steps === "number" && Number.isFinite(d.steps) && d.steps > 1) {
        const count = Math.min(100, Math.floor(d.steps));
        for (let i = 1; i < count; i++) {
          const t = i / count;
          moveSteps.push({
            x: d.fromX + (d.toX - d.fromX) * t,
            y: d.fromY + (d.toY - d.fromY) * t,
          });
        }
      }
      for (const s of moveSteps) {
        handlePointer({ kind: "move", ...pt(s.x, s.y), modifiers: d.modifiers });
      }
      handlePointer({ kind: "move", ...pt(d.toX, d.toY), modifiers: d.modifiers });
      handlePointer({
        kind: "up",
        ...pt(d.toX, d.toY),
        button: "left",
        clickCount: 1,
        modifiers: d.modifiers,
        suppressClick: true,
      });
    } finally {
      dragging = false;
    }
    return { outcome: "not_draggable" };
  }

  const dt = typeof globalThis.DataTransfer === "function" ? new globalThis.DataTransfer() : null;
  const mods = modFlags(d.modifiers);
  const DragCtor = typeof globalThis.DragEvent === "function" ? globalThis.DragEvent : null;
  const ev = (type, x, y) =>
    DragCtor
      ? new DragCtor(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: x,
          clientY: y,
          dataTransfer: dt,
          ...mods,
        })
      : makeMouseEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: x,
          clientY: y,
          ...mods,
        });

  const startNotPrevented = draggable.dispatchEvent(ev("dragstart", d.fromX, d.fromY));
  if (!startNotPrevented) {
    return { outcome: "cancelled" };
  }

  let dropAccepted = false;
  if (dst) {
    dst.dispatchEvent(ev("dragenter", d.toX, d.toY));
    const dragoverNotPrevented = dst.dispatchEvent(ev("dragover", d.toX, d.toY));
    dropAccepted = !dragoverNotPrevented;
    if (dropAccepted) {
      dst.dispatchEvent(ev("drop", d.toX, d.toY));
    }
  }
  draggable.dispatchEvent(ev("dragend", d.toX, d.toY));
  return { outcome: dropAccepted ? "dropped" : "not_accepted" };
}
