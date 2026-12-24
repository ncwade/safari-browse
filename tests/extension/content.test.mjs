import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { handleDrag, handleKey, handlePointer, insertIntoEditable, resetInputState } from "../../safari-ext/src/content/input.mjs";
import { createContentDispatcher } from "../../safari-ext/src/content/main.mjs";
import { createPageHelpers } from "../../safari-ext/src/helpers/index.mjs";

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.defaultPrevented = false;
    this.cancelable = Boolean(init.cancelable);
    Object.assign(this, init);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
}

class FakeElement {
  constructor(tagName, attrs = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
    this.attrs = { ...attrs };
    this.listeners = new Map();
    this.parentElement = null;
    this.draggable = Boolean(attrs.draggable);
    this.isContentEditable = Boolean(attrs.isContentEditable);
    this.disabled = Boolean(attrs.disabled);
    this.readOnly = Boolean(attrs.readOnly);
    this.multiple = Boolean(attrs.multiple);
    this.type = attrs.type || "text";
    this.name = attrs.name || "";
    this.src = attrs.src || "";
    this._value = attrs.value || "";
    this.tabIndex = attrs.tabIndex ?? -1;
    this.rect = attrs.rect || { left: 0, top: 0, width: 100, height: 30 };
    this.events = [];
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    return k in this.attrs;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  getBoundingClientRect() {
    return this.rect;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    this.events.push(ev);
    const list = this.listeners.get(ev.type) || [];
    for (const fn of list) fn(ev);
    return !ev.defaultPrevented;
  }
  focus() {
    globalThis.document.activeElement = this;
  }
}

class FakeInput extends FakeElement {
  constructor(attrs = {}) {
    super("INPUT", attrs);
    this.throwSelection = Boolean(attrs.throwSelection);
  }
  get selectionStart() {
    if (this.throwSelection) throw new Error("Failed to read selectionStart on email/number input");
    return this._value.length;
  }
  get selectionEnd() {
    if (this.throwSelection) throw new Error("Failed to read selectionEnd on email/number input");
    return this._value.length;
  }
  setSelectionRange() {}
}

class FakeTextArea extends FakeElement {
  constructor(attrs = {}) {
    super("TEXTAREA", attrs);
  }
  get selectionStart() {
    return this._value.length;
  }
  get selectionEnd() {
    return this._value.length;
  }
  setSelectionRange() {}
}

function setupFakeDom() {
  resetInputState();
  const body = new FakeElement("BODY");
  const docEl = new FakeElement("HTML");
  const hitMap = { el: body };
  const execCalls = [];
  const windowScrollCalls = [];
  globalThis.Event = FakeEvent;
  globalThis.MouseEvent = FakeEvent;
  globalThis.PointerEvent = FakeEvent;
  globalThis.KeyboardEvent = FakeEvent;
  globalThis.InputEvent = FakeEvent;
  globalThis.DragEvent = FakeEvent;
  globalThis.WheelEvent = FakeEvent;
  globalThis.File = class {
    constructor(parts, name, opts = {}) {
      this.parts = parts;
      this.name = name;
      this.type = opts.type || "";
    }
  };
  globalThis.DataTransfer = class {
    constructor() {
      const files = [];
      this.files = files;
      this.items = { add(f) { files.push(f); } };
    }
  };
  globalThis.HTMLInputElement = FakeInput;
  globalThis.HTMLTextAreaElement = FakeTextArea;
  globalThis.HTMLButtonElement = class extends FakeElement {};
  globalThis.HTMLAnchorElement = class extends FakeElement {};
  globalThis.HTMLSelectElement = class extends FakeElement {};
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 880,
    screenX: 0,
    screenY: 0,
    scrollX: 0,
    scrollY: 0,
    parent: null,
    top: null,
    scrollBy(dx, dy) {
      this.scrollX += dx;
      this.scrollY += dy;
      windowScrollCalls.push({ op: "scrollBy", dx, dy });
    },
    scrollTo(x, y) {
      this.scrollX = x;
      this.scrollY = y;
      windowScrollCalls.push({ op: "scrollTo", x, y });
    },
    getComputedStyle: () => ({ overflowX: "visible", overflowY: "visible", transform: "none" }),
  };
  globalThis.window.parent = globalThis.window;
  globalThis.window.top = globalThis.window;
  globalThis.getComputedStyle = globalThis.window.getComputedStyle;
  globalThis.location = { href: "https://example.test/form", origin: "https://example.test" };
  docEl.scrollHeight = 2500;
  body.scrollHeight = 2500;
  globalThis.document = {
    documentElement: docEl,
    scrollingElement: docEl,
    body,
    activeElement: body,
    elementFromPoint: () => hitMap.el,
    querySelectorAll: () => [],
    execCommand(cmd, _ui, val) {
      execCalls.push({ cmd, val });
      return true;
    },
  };
  return { hitMap, execCalls, body, windowScrollCalls };
}

describe("content dispatcher security & batched snapshotCapture", () => {
  beforeEach(() => setupFakeDom());

  it("refuses unsupported isolated-world actions and enforces sender.id & topFrameOnly", async () => {
    const dispatcher = createContentDispatcher({
      docToken: "doc-abc",
      browser: { runtime: { id: "my-ext" } },
    });

    assert.equal(Object.isFrozen(dispatcher), true);
    assert.equal(dispatcher.handleMessage({ __sbx: true, action: "ping" }, { id: "evil-ext" }), undefined);
    assert.equal(dispatcher.handleMessage({ __sbx: true, action: "ping" }, undefined), undefined);

    // Subframe ignores messages with topFrameOnly: true
    globalThis.window.top = {};
    assert.equal(
      dispatcher.handleMessage({ __sbx: true, action: "ping", topFrameOnly: true }, { id: "my-ext" }),
      undefined,
    );
    // Top frame handles topFrameOnly: true
    globalThis.window.top = globalThis.window;
    const okMsg = await dispatcher.handleMessage({ __sbx: true, action: "ping", topFrameOnly: true }, { id: "my-ext" });
    assert.equal(okMsg.ok, true);

    for (const forbidden of ["evaluate", "call", "webmcp", "installHelpers", "callHelper", "release", "viewport", "pointer", "key", "insertText"]) {
      await assert.rejects(
        () => dispatcher.dispatch(forbidden, { code: "1+1" }),
        (err) => err.__sbxCode === "unsupported",
        `expected ${forbidden} to be unsupported`,
      );
    }
    await assert.rejects(
      () => dispatcher.dispatch("ping", { expectedDocToken: "stale-doc" }),
      (err) => err.__sbxCode === "stale",
    );
  });

  it("runs snapshotCapture with settle, maxNodes, includeUrls, and caches helpers across calls", async () => {
    const calls = [];
    const btn = new FakeElement("BUTTON");
    const createHelpers = () => {
      calls.push("createHelpers");
      return {
        ...createPageHelpers(),
        async domQuiet() {
          calls.push("domQuiet");
          return true;
        },
        capture(settings) {
          calls.push(["capture", settings.depth]);
          return { entries: [{ role: "button", name: "Go" }] };
        },
        ariaSnapshot(_root, ariaOpts) {
          calls.push(["ariaSnapshot", ariaOpts.maxNodes]);
          return { json: { role: "document", children: [{ role: "button", name: "Go", ref: "e1" }] }, truncated: true };
        },
        renderAria(_tree, renderOpts) {
          calls.push(["renderAria", renderOpts.includeUrls]);
          return '- button "Go" [ref=e1]';
        },
        ariaRef(id) {
          return id === "e1" ? btn : null;
        },
      };
    };

    const dispatcher = createContentDispatcher({ docToken: "doc-snap", createHelpers });
    const res = await dispatcher.dispatch("snapshotCapture", {
      settle: true,
      maxNodes: 25,
      includeUrls: true,
      settings: { depth: 8 },
    });
    assert.equal(res.kind, "snapshotCapture");
    assert.equal(res.installedHelpers, true);
    assert.equal(res.truncated, true);
    assert.equal(res.refsRemembered, 1);
    assert.equal(res.ariaYaml, '- button "Go" [ref=e1]');
    assert.deepEqual(calls, [
      "createHelpers",
      "domQuiet",
      ["ariaSnapshot", 25],
      ["renderAria", true],
      ["capture", 8],
    ]);

    // Second call reuses helpers
    const res2 = await dispatcher.dispatch("snapshotCapture", {});
    assert.equal(res2.installedHelpers, false);
  });

  it("clears stale refs in place on closure refElements and populates capture.entries[].ref on first snapshot", async () => {
    const btnA = new FakeElement("BUTTON");
    btnA.isConnected = true;
    btnA.tagName = "BUTTON";
    btnA.attrs = {};
    btnA.children = [];
    btnA.childNodes = [{ nodeType: 3, nodeValue: "Alpha" }];
    btnA.hasAttribute = (k) => k in btnA.attrs;
    const btnB = new FakeElement("BUTTON");
    btnB.isConnected = true;
    btnB.tagName = "BUTTON";
    btnB.attrs = {};
    btnB.children = [];
    btnB.childNodes = [{ nodeType: 3, nodeValue: "Beta" }];
    btnB.hasAttribute = (k) => k in btnB.attrs;

    const body = globalThis.document.body;
    body.children = [btnA, btnB];
    body.childNodes = [btnA, btnB];

    const dispatcher = createContentDispatcher({ docToken: "doc-refs" });
    const snap1 = await dispatcher.dispatch("snapshotCapture", {});
    assert.equal(snap1.refsRemembered, 2);
    assert.ok(snap1.capture.entries[0].ref, "first snapshot capture entry must include ref");
    assert.equal(snap1.capture.entries[0].ref, "e1");
    assert.equal(snap1.capture.entries[1].ref, "e2");

    // Second snapshot has only btnA — stale ref e2 MUST be cleared from closure refElements
    body.children = [btnA];
    body.childNodes = [btnA];
    const snap2 = await dispatcher.dispatch("snapshotCapture", {});
    assert.equal(snap2.refsRemembered, 1);
    await assert.rejects(
      () => dispatcher.dispatch("click", { ref: "e2" }),
      (err) => err.__sbxCode === "stale",
    );
  });

  it("resolves payload.ref before clearing refs and preserves existing eN keys on mergeRefs: true", async () => {
    const makeBtn = (label) => {
      const el = new FakeElement("BUTTON");
      el.isConnected = true;
      el.attrs = {};
      el.children = [];
      el.childNodes = [{ nodeType: 3, nodeValue: label }];
      el.hasAttribute = (k) => k in el.attrs;
      return el;
    };
    const makeDiv = (children) => {
      const el = new FakeElement("DIV");
      el.isConnected = true;
      el.attrs = {};
      el.children = children;
      el.childNodes = children;
      el.hasAttribute = (k) => k in el.attrs;
      return el;
    };
    const childBtn = makeBtn("Inside");
    const section = makeDiv([childBtn]);
    const otherBtn = makeBtn("Outside");
    const body = globalThis.document.body;
    body.children = [section, otherBtn];
    body.childNodes = [section, otherBtn];

    // Give section a role so it gets a ref
    section.attrs.role = "region";
    section.attrs["aria-label"] = "Panel";

    const disp = createContentDispatcher({ docToken: "doc-merge" });
    const first = await disp.dispatch("snapshotCapture", {});
    const panelRef = first.refs.find((r) => r.role === "region" && r.name === "Panel");
    const outsideRef = first.refs.find((r) => r.role === "button" && r.name === "Outside");
    assert.ok(panelRef && outsideRef);

    // Ref-scoped snapshot with mergeRefs: false must still capture childBtn inside panelRef!
    const scoped = await disp.dispatch("snapshotCapture", { ref: { id: panelRef.id }, mergeRefs: false });
    assert.equal(scoped.capture.entries.length, 1);
    assert.equal(scoped.capture.entries[0].name, "Inside");

    // mergeRefs: true must preserve existing e1 and assign higher eN to new nodes
    const added = makeBtn("Added");
    body.children = [section, otherBtn, added];
    body.childNodes = [section, otherBtn, added];
    const merged = await disp.dispatch("snapshotCapture", { mergeRefs: true });
    const existingIds = new Set(scoped.refs.map((r) => r.id));
    const newIds = merged.refs.map((r) => r.id);
    assert.ok(newIds.every((id) => !existingIds.has(id)), `expected mergeRefs to allocate fresh ids above ${[...existingIds]}, got ${newIds}`);
    // Previous ref scoped.refs[0].id must still resolve
    const prevRefClick = await disp.dispatch("click", { ref: scoped.refs[0].id });
    assert.equal(prevRefClick.clicked, true);

    // Stale/missing payload.ref MUST throw "stale" (never fall through to repopulated refElements)
    await assert.rejects(
      () => disp.dispatch("snapshotCapture", { ref: { id: "e999" } }),
      (err) => err.__sbxCode === "stale",
    );

    // Unmatched payload.rootSelector MUST throw "not_found" (never fall back to document.body)
    await assert.rejects(
      () => disp.dispatch("snapshotCapture", { rootSelector: "#does-not-exist" }),
      (err) => err.__sbxCode === "not_found",
    );

    // Unmatched payload.selector MUST throw "not_found" BEFORE clearing refs (prior refs remain intact)
    await assert.rejects(
      () => disp.dispatch("snapshotCapture", { selector: "#does-not-exist" }),
      (err) => err.__sbxCode === "not_found",
    );
    const refStillAlive = await disp.dispatch("click", { ref: scoped.refs[0].id });
    assert.equal(refStillAlive.clicked, true);
  });

  it("clears data-sbx-eval-target recursively including Shadow DOM", async () => {
    const target = new FakeElement("DIV", { "data-sbx-eval-target": "el-99" });
    const shadowRoot = {
      querySelectorAll: (sel) => (sel.includes("el-99") ? [target] : []),
    };
    globalThis.document.querySelectorAll = (sel) => (sel === "*" ? [{ shadowRoot }] : []);

    const dispatcher = createContentDispatcher({ docToken: "doc-clr" });
    const res = await dispatcher.dispatch("clearEvalTarget", { markerId: "el-99" });
    assert.deepEqual(res, { ok: true, removed: 1 });
    assert.equal(target.getAttribute("data-sbx-eval-target"), null);
  });

  it("returns location.origin alongside href and docToken from ping (including about:blank inherited origin)", async () => {
    const dispatcher = createContentDispatcher({ docToken: "doc-ping-1" });

    globalThis.location = { href: "https://app.example.test/path?q=1", origin: "https://app.example.test" };
    const topRes = await dispatcher.dispatch("ping");
    assert.equal(topRes.ok, true);
    assert.equal(topRes.href, "https://app.example.test/path?q=1");
    assert.equal(topRes.origin, "https://app.example.test");
    assert.equal(topRes.docToken, "doc-ping-1");

    // Inherited origin on an about:blank subframe
    globalThis.location = { href: "about:blank", origin: "https://parent.example.test" };
    const blankRes = await dispatcher.dispatch("ping");
    assert.equal(blankRes.href, "about:blank");
    assert.equal(blankRes.origin, "https://parent.example.test");
    assert.equal(blankRes.docToken, "doc-ping-1");

    // Graceful empty string fallback when location.origin is unavailable
    globalThis.location = { href: "about:blank" };
    const missingOriginRes = await dispatcher.dispatch("ping");
    assert.equal(missingOriginRes.origin, "");
  });
});

describe("synthetic input engine & high-level actions", () => {
  it("handles email/number inputs without selectionStart, Shift+Enter, contentEditable, modifiers, and drag", () => {
    const { hitMap, execCalls } = setupFakeDom();

    const email = new FakeInput({ type: "email", throwSelection: true });
    email.focus();
    assert.equal(insertIntoEditable(email, "a@b.co").ok, true);
    assert.equal(email.value, "a@b.co");

    const num = new FakeInput({ type: "number", throwSelection: true });
    num.focus();
    assert.equal(insertIntoEditable(num, "42").ok, true);
    assert.equal(num.value, "42");

    const ce = new FakeElement("DIV", { isContentEditable: true });
    ce.focus();
    assert.equal(handleKey({ down: true, key: "Enter", modifiers: 8 }).ok, true); // Shift+Enter
    assert.equal(execCalls[0].cmd, "insertLineBreak");
    assert.equal(handleKey({ down: true, key: "Enter", modifiers: 0 }).ok, true);
    assert.equal(execCalls[1].cmd, "insertParagraph");

    // Pointer click with shift modifier
    const btn = new FakeElement("BUTTON");
    hitMap.el = btn;
    handlePointer({ kind: "down", x: 10, y: 10, button: "left", modifiers: 8 });
    handlePointer({ kind: "up", x: 10, y: 10, button: "left", modifiers: 8 });
    const click = btn.events.find((e) => e.type === "click");
    assert.ok(click);
    assert.equal(click.shiftKey, true);

    // HTML5 drag accepted vs non-draggable fallback without stray click
    const src = new FakeElement("DIV", { draggable: true });
    const dst = new FakeElement("DIV");
    dst.addEventListener("dragover", (e) => e.preventDefault());
    hitMap.el = src;
    assert.equal(handleDrag({ fromX: 1, fromY: 1, toX: 2, toY: 2 }).outcome, "not_accepted");
    globalThis.document.elementFromPoint = (x) => (x === 1 ? src : dst);
    assert.equal(handleDrag({ fromX: 1, fromY: 1, toX: 2, toY: 2 }).outcome, "dropped");

    const plain = new FakeElement("DIV");
    globalThis.document.elementFromPoint = (x) => (x === 1 ? plain : dst);
    dst.events.length = 0;
    assert.equal(handleDrag({ fromX: 1, fromY: 1, toX: 2, toY: 2 }).outcome, "not_draggable");
    assert.equal(dst.events.some((e) => e.type === "click"), false);
  });

  it("supports click, fill (clear: false, disabled, readOnly), upload non-multiple rejection, scroll top/bottom, drag string endpoints, select, press, and wait_for", async () => {
    const { hitMap, windowScrollCalls } = setupFakeDom();
    const btn = new FakeElement("BUTTON");
    const input = new FakeInput({ type: "text", value: "hello" });
    const disabledInput = new FakeInput({ type: "text", disabled: true });
    const readonlyInput = new FakeInput({ type: "text", readOnly: true });
    const nonEditable = new FakeElement("DIV");
    const cb = new FakeInput({ type: "checkbox" });
    cb.checked = false;
    const selEl = new FakeElement("SELECT");
    const singleFile = new FakeInput({ type: "file", multiple: false });
    const multiFile = new FakeInput({ type: "file", multiple: true });
    let capturedOptSpecs = null;

    const helpersObj = {
      ...createPageHelpers(),
      ariaRef: (id) => ({ e13: btn, e2: input, e9: cb, e10: selEl, eDis: disabledInput, eRo: readonlyInput, eDiv: nonEditable }[id] || null),
      fill: (el, value) => {
        el.value = value;
        return "done";
      },
      selectOptions: (_el, opts) => {
        capturedOptSpecs = opts;
        return ["blue"];
      },
      domQuiet: () => "quiet",
    };
    hitMap.el = btn;

    const disp = createContentDispatcher({
      browser: { runtime: { id: "ext-1" } },
      createHelpers: () => helpersObj,
    });

    const clickRes = await disp.dispatch("click", { ref: "e13" });
    assert.equal(clickRes.clicked, true);
    assert.ok(btn.events.some((e) => e.type === "click"));

    // fill with clear: false appends instead of overwriting
    const appendRes = await disp.dispatch("fill", { ref: "e2", value: " world", clear: false });
    assert.equal(appendRes.filled, true);
    assert.equal(input.value, "hello world");

    // fill with default clear: true overwrites
    await disp.dispatch("fill", { ref: "e2", value: "fresh" });
    assert.equal(input.value, "fresh");

    // fill refuses disabled, readOnly, and non-editable
    await assert.rejects(() => disp.dispatch("fill", { ref: "eDis", value: "x" }), (e) => e.__sbxCode === "refused");
    await assert.rejects(() => disp.dispatch("fill", { ref: "eRo", value: "x" }), (e) => e.__sbxCode === "refused");
    await assert.rejects(() => disp.dispatch("fill", { ref: "eDiv", value: "x" }), (e) => e.__sbxCode === "unsupported");

    const checkRes = await disp.dispatch("fill", { ref: "e9", checked: true });
    assert.equal(checkRes.checked, true);
    assert.equal(cb.checked, true);

    const markRes = await disp.dispatch("markEvalTarget", { ref: "e13", markerId: "el-test-1" });
    assert.equal(markRes.marked, true);
    assert.equal(btn.getAttribute("data-sbx-eval-target"), "el-test-1");

    const pressRes = await disp.dispatch("press", { ref: "e2", key: "Enter" });
    assert.equal(pressRes.pressed, "Enter");
    assert.ok(input.events.some((e) => e.type === "keydown" && e.key === "Enter"));

    const selRes = await disp.dispatch("select", { ref: "e10", value: "blue" });
    assert.equal(selRes.ok, true);
    assert.deepEqual(capturedOptSpecs, [{ valueOrLabel: "blue" }]);

    // upload rejects multiple files when !multiple, allows when multiple
    globalThis.document.querySelector = (s) => (s === "#file1" ? singleFile : s === "#fileM" ? multiFile : null);
    await assert.rejects(
      () => disp.dispatch("upload", {
        selector: "#file1",
        files: [
          { name: "a.txt", mimeType: "text/plain", base64: btoa("a") },
          { name: "b.txt", mimeType: "text/plain", base64: btoa("b") },
        ],
      }),
      (err) => err.__sbxCode === "refused" && /multiple/i.test(err.message),
    );
    const upMulti = await disp.dispatch("upload", {
      selector: "#fileM",
      files: [
        { name: "a.txt", mimeType: "text/plain", base64: btoa("a") },
        { name: "b.txt", mimeType: "text/plain", base64: btoa("b") },
      ],
    });
    assert.equal(upMulti.count, 2);

    // scroll top/bottom on window and target element
    const bot = await disp.dispatch("scroll", { direction: "bottom" });
    assert.equal(bot.scrollY, 2500);
    const top = await disp.dispatch("scroll", { direction: "top" });
    assert.equal(top.scrollY, 0);
    assert.ok(windowScrollCalls.some((c) => c.op === "scrollTo" && c.y === 2500));
    assert.ok(windowScrollCalls.some((c) => c.op === "scrollTo" && c.y === 0));

    const scroller = new FakeElement("DIV");
    scroller.scrollHeight = 800;
    scroller.scrollTop = 100;
    globalThis.document.querySelector = (s) => (s === "#box" ? scroller : null);
    await disp.dispatch("scroll", { selector: "#box", direction: "bottom" });
    assert.equal(scroller.scrollTop, 800);
    await disp.dispatch("scroll", { selector: "#box", direction: "top" });
    assert.equal(scroller.scrollTop, 0);

    // drag with string from/to selectors + numeric steps interpolation
    const plainSrc = new FakeElement("DIV", { rect: { left: 0, top: 0, width: 20, height: 20 } });
    const plainDst = new FakeElement("DIV", { rect: { left: 100, top: 0, width: 20, height: 20 } });
    const moves = [];
    globalThis.document.querySelector = (s) => (s === "#s" ? plainSrc : s === "#d" ? plainDst : null);
    globalThis.document.elementFromPoint = (x) => {
      moves.push(x);
      return x < 50 ? plainSrc : plainDst;
    };
    hitMap.el = plainSrc;
    const dragStr = await disp.dispatch("drag", { from: "#s", to: "#d", steps: 4 });
    assert.equal(dragStr.outcome, "not_draggable");
    assert.ok(moves.includes(35) && moves.includes(60) && moves.includes(85), `expected interpolated moves, got: ${moves}`);

    // type coerces numeric text and honors delayMs
    const numTarget = new FakeInput({ type: "text", value: "" });
    globalThis.document.querySelector = (s) => (s === "#num" ? numTarget : null);
    const t0 = Date.now();
    await disp.dispatch("type", { selector: "#num", text: 1234, delayMs: 15 });
    const elapsed = Date.now() - t0;
    assert.equal(numTarget.value, "1234");
    assert.ok(elapsed >= 35, `expected delayMs >= 35ms across 3 gaps, got ${elapsed}ms`);

    // click and fill honor timeoutMs waiting for delayed element
    let delayedEl = null;
    let delayedBtn = null;
    globalThis.document.querySelector = (s) => (s === "#late-in" ? delayedEl : s === "#late-btn" ? delayedBtn : null);
    setTimeout(() => {
      delayedEl = new FakeInput({ type: "text", value: "" });
      delayedBtn = new FakeElement("BUTTON");
    }, 40);
    const lateFill = await disp.dispatch("fill", { selector: "#late-in", value: "arrived", timeoutMs: 400 });
    assert.equal(lateFill.filled, true);
    assert.equal(delayedEl.value, "arrived");
    const lateClick = await disp.dispatch("click", { selector: "#late-btn", timeoutMs: 400 });
    assert.equal(lateClick.clicked, true);

    await assert.rejects(
      () => disp.dispatch("click", { selector: "#never-there", timeoutMs: 50 }),
      (err) => err.__sbxCode === "not_found",
    );

    // stale ref fails immediately with "stale" (does not poll or turn into "not_found")
    const staleStart = Date.now();
    await assert.rejects(
      () => disp.dispatch("click", { ref: "e999", timeoutMs: 500 }),
      (err) => err.__sbxCode === "stale",
    );
    assert.ok(Date.now() - staleStart < 100, "stale ref must fail immediately");

    // fill.fields shares a single timeoutMs budget across all fields
    const batchStart = Date.now();
    globalThis.document.querySelector = () => null;
    await assert.rejects(
      () => disp.dispatch("fill", {
        timeoutMs: 80,
        fields: [
          { selector: "#missing-1", value: "a" },
          { selector: "#missing-2", value: "b" },
          { selector: "#missing-3", value: "c" },
        ],
      }),
      (err) => err.__sbxCode === "not_found",
    );
    assert.ok(Date.now() - batchStart < 250, "fill.fields must share one deadline");

    // type delayMs enforces total 25000ms duration cap
    const capTarget = new FakeInput({ type: "text", value: "" });
    globalThis.document.querySelector = (s) => (s === "#cap" ? capTarget : null);
    const origDateNow = Date.now;
    let fakeNow = origDateNow();
    Date.now = () => fakeNow;
    try {
      const p = disp.dispatch("type", { selector: "#cap", text: "abcde", delayMs: 5 });
      setTimeout(() => { fakeNow += 26000; }, 1);
      await assert.rejects(
        () => p,
        (err) => err.__sbxCode === "timeout" && /budget/i.test(err.message),
      );
    } finally {
      Date.now = origDateNow;
    }

    // wait_for supports timeoutMs, urlRegex, load, and state: networkidle
    globalThis.location = { href: "https://example.test/dashboard/42" };
    globalThis.document.readyState = "complete";
    let domQuietCalled = 0;
    const d2 = createContentDispatcher({
      browser: { runtime: { id: "ext-1" } },
      createHelpers: () => ({
        ...createPageHelpers(),
        domQuiet: () => { domQuietCalled++; return "quiet"; },
      }),
    });
    const wRes = await d2.dispatch("wait_for", {
      urlRegex: "/dashboard/\\d+$",
      load: true,
      state: "networkidle",
      timeoutMs: 500,
    });
    assert.equal(wRes.ok, true);
    assert.equal(domQuietCalled, 1);

    await assert.rejects(
      () => d2.dispatch("wait_for", { urlRegex: "/never-matches", timeoutMs: 50 }),
      (err) => err.__sbxCode === "timeout",
    );
  });
});
