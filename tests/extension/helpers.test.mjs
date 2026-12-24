import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accessibleName,
  buildAriaTree,
  cssSelectorFor,
  implicitRole,
  renderAriaYaml,
} from "../../safari-ext/src/helpers/aria.mjs";
import { createPageHelpers } from "../../safari-ext/src/helpers/index.mjs";
import { PACKAGED_HANDLERS } from "../../safari-ext/src/helpers/packaged.mjs";
import { queryAll, queryOne } from "../../safari-ext/src/helpers/selectors.mjs";

function makeEl(tag, attrs = {}, props = {}, children = []) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    children: [],
    childNodes: [],
    parentElement: null,
    isConnected: true,
    hidden: Boolean(attrs.hidden !== undefined),
    value: props.value ?? attrs.value ?? "",
    checked: Boolean(props.checked),
    disabled: Boolean(props.disabled || attrs.disabled !== undefined),
    selected: Boolean(props.selected),
    multiple: Boolean(props.multiple || attrs.multiple !== undefined),
    isContentEditable: Boolean(props.isContentEditable),
    options: props.options || [],
    shadowRoot: props.shadowRoot || null,
    events: [],
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getBoundingClientRect() { return props.rect || { left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30, x: 10, y: 20 }; },
    dispatchEvent(ev) { this.events.push(ev.type); return true; },
    focus() { this.focused = true; },
    matches(sel) {
      return sel.split(",").map((s) => s.trim()).some((part) => {
        if (part === "button") return this.tagName === "BUTTON";
        if (part === "a[href]") return this.tagName === "A" && this.hasAttribute("href");
        if (part === "input") return this.tagName === "INPUT";
        if (part === "select") return this.tagName === "SELECT";
        if (part === "textarea") return this.tagName === "TEXTAREA";
        if (part === "[role=\"button\"]") return this.getAttribute("role") === "button";
        return false;
      });
    },
    getRootNode() { return this._root || doc; },
    querySelectorAll(sel) {
      const m = sel.match(/^label\[for="(.+)"\]$/);
      if (m) {
        return walk(this).filter((n) => n.tagName === "LABEL" && n.getAttribute("for") === m[1]);
      }
      if (sel.startsWith("#")) {
        const id = sel.slice(1);
        return walk(this).filter((n) => n.getAttribute("id") === id);
      }
      return walk(this).filter((n) => n.tagName.toLowerCase() === sel.toLowerCase());
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    get textContent() {
      if (props.text !== undefined) return props.text;
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(" ");
    },
  };
  for (const child of children) {
    if (typeof child === "string") {
      el.childNodes.push({ nodeType: 3, nodeValue: child });
    } else {
      child.parentElement = el;
      el.children.push(child);
      el.childNodes.push(child);
    }
  }
  return el;
}

function walk(root) {
  const out = [];
  const visit = (n) => {
    for (const c of n.children || []) {
      out.push(c);
      if (c.shadowRoot) visit(c.shadowRoot);
      visit(c);
    }
  };
  visit(root);
  return out;
}

let doc;
function makeDoc(bodyChildren, title = "Test Page") {
  const body = makeEl("body", {}, {}, bodyChildren);
  doc = {
    nodeType: 9,
    title,
    body,
    children: [body],
    getElementById(id) { return walk(body).find((n) => n.getAttribute("id") === id) || null; },
    querySelectorAll(sel) { return body.querySelectorAll(sel); },
    querySelector(sel) { return body.querySelector(sel); },
  };
  globalThis.document = doc;
  globalThis.location = { href: "https://example.test/page" };
  return doc;
}

describe("page helpers: ARIA, selectors, actions, and packaged scripts", () => {
  it("computes implicit roles, accessible names, YAML snapshots, and Shadow DOM refs", () => {
    const lblText = makeEl("span", { id: "lbl-1" }, {}, ["Secret Code"]);
    const labelledInput = makeEl("input", { type: "text", "aria-labelledby": "lbl-1", id: "code" });
    const emailLabel = makeEl("label", { for: "email" }, {}, ["Email"]);
    const emailInput = makeEl("input", { type: "email", id: "email" }, { value: "a@b.test" });
    const shadowBtn = makeEl("button", { "data-testid": "shadow-go" }, {}, ["Shadow Go"]);
    const host = makeEl("div", { id: "host" });
    const shadowRoot = {
      nodeType: 11,
      host,
      children: [shadowBtn],
      querySelectorAll(sel) { return makeEl("div", {}, {}, [shadowBtn]).querySelectorAll(sel); },
    };
    shadowBtn._root = shadowRoot;
    host.shadowRoot = shadowRoot;
    const h1 = makeEl("h1", {}, {}, ["Welcome"]);
    const submit = makeEl("button", { id: "sub" }, {}, ["Submit"]);
    const agree = makeEl("input", { type: "checkbox", id: "agree", "aria-label": "Agree" }, { checked: true });
    const wrapLabel = makeEl("label", {}, {}, ["City", makeEl("input", { type: "text" })]);
    const hiddenBtn = makeEl("button", { hidden: "" }, {}, ["Hidden"]);

    makeDoc([h1, lblText, labelledInput, emailLabel, emailInput, agree, wrapLabel, submit, host, hiddenBtn]);

    assert.equal(implicitRole(submit), "button");
    assert.equal(implicitRole(emailInput), "textbox");
    assert.equal(implicitRole(agree), "checkbox");
    assert.equal(accessibleName(labelledInput), "Secret Code");
    assert.equal(accessibleName(emailInput), "Email");
    assert.equal(accessibleName(wrapLabel.children[0]), "City");
    assert.equal(cssSelectorFor(shadowBtn), "#host >> [data-testid=\"shadow-go\"]");

    const refMap = new Map();
    const tree = buildAriaTree(doc.body, {}, refMap);
    const yaml = renderAriaYaml(tree.json);
    assert.match(yaml, /heading "Welcome" \[level=1\]/);
    assert.match(yaml, /textbox "Email" \[ref=e\d+\]: a@b\.test/);
    assert.match(yaml, /checkbox "Agree" \[checked\] \[ref=e\d+\]/);
    assert.match(yaml, /button "Submit" \[ref=e\d+\]/);
    assert.match(yaml, /button "Shadow Go" \[ref=e\d+\]/);
    assert.doesNotMatch(yaml, /Hidden/);

    const helpers = createPageHelpers();
    const snap = helpers.ariaSnapshot(doc.body, {});
    assert.ok(helpers.renderAria(snap).includes("Shadow Go"));
    assert.equal(helpers.query('role=button[name="Shadow Go"]'), shadowBtn);
    assert.equal(helpers.query('role=button[name="submit"i]'), submit);
    assert.equal(helpers.query('role=button[name="Submit"s]'), submit);
    assert.equal(helpers.query('role=button[name=/^Sub/]'), submit);
    assert.equal(helpers.query('role=checkbox[checked=true]'), agree);
    assert.equal(helpers.query('role=heading[level=1]'), h1);
    assert.equal(helpers.query('internal:label="Email"s'), emailInput);
    assert.equal(helpers.query('internal:testid=[data-testid="shadow-go"s]'), shadowBtn);
    assert.equal(helpers.query('button >> visible=true >> nth=-1'), shadowBtn);
    assert.equal(helpers.query('button >> nth=-1'), hiddenBtn);
    assert.equal(queryOne('internal:text="Welcome"s', helpers.refElements, doc), h1);
    assert.equal(queryAll('button >> visible=true', helpers.refElements, doc).length, 2);
  });

  it("supports has-text, has, and/or filters, fill, selectOptions, and packaged scripts", async () => {
    const optRed = { value: "red", text: "Red", label: "Red", selected: false };
    const optBlue = { value: "blue", text: "Blue", label: "Blue", selected: false };
    const sel = makeEl("select", { id: "color" }, { options: [optRed, optBlue] });
    const inp = makeEl("input", { id: "name", type: "text" }, { value: "" });
    const cardBtn = makeEl("button", {}, {}, ["Open"]);
    const card = makeEl("div", { id: "card" }, {}, [makeEl("span", {}, {}, ["Special"]), cardBtn]);
    const otherBtn = makeEl("button", {}, {}, ["Close"]);
    makeDoc([sel, inp, card, otherBtn], "Demo Title");

    const helpers = createPageHelpers();
    assert.equal(queryOne('div >> internal:has-text="Special"', helpers.refElements, doc), card);
    assert.equal(queryOne('div >> internal:has="button"', helpers.refElements, doc), card);
    assert.equal(queryAll('button >> internal:or="select"', helpers.refElements, doc).length, 3);
    assert.equal(queryAll('button >> internal:and="internal:text=\\"Open\\""', helpers.refElements, doc).length, 1);

    assert.equal(helpers.fill(inp, "Alice"), "done");
    assert.equal(inp.value, "Alice");
    assert.ok(inp.events.includes("input") && inp.events.includes("change"));

    assert.deepEqual(helpers.selectOptions(sel, [{ valueOrLabel: "Blue" }]), ["blue"]);
    assert.equal(optBlue.selected, true);
    assert.equal(optRed.selected, false);
    assert.deepEqual(helpers.selectOptions(sel, [{ index: 0 }]), ["red"]);

    assert.deepEqual(PACKAGED_HANDLERS["tab-info"](), ["https://example.test/page", "Demo Title"]);
    const labels = PACKAGED_HANDLERS.labels(20);
    assert.ok(labels.labels.length >= 3);
    assert.deepEqual(await PACKAGED_HANDLERS["demonstrate-take"]("missing", 0), []);
    assert.equal(await PACKAGED_HANDLERS["handoff-wait"]("missing", 0), null);

    // Unmatched captureSelector / captureRef must return empty result instead of falling back to document.body
    assert.deepEqual(helpers.captureSelector("#missing-sel", {}), { entries: [], truncated: false });
    assert.deepEqual(helpers.captureRef("e999", "button", "Nope", "#missing-sel", {}), { entries: [], truncated: false });
  });

  it("round-trips queryOne(cssSelectorFor(shadowBtn)) on non-piercing Shadow DOM and traverses nested Shadow DOM linearly", () => {
    const counts = new Map();
    const bump = (key) => counts.set(key, (counts.get(key) || 0) + 1);

    // Build a realistic non-piercing DOM tree (querySelectorAll only searches light DOM of its own scope)
    const lightOnlyWalk = (root) => {
      const out = [];
      const w = (n) => {
        for (const c of n.children || []) {
          out.push(c);
          w(c);
        }
      };
      w(root);
      return out;
    };
    const attachLightQsa = (node, label) => {
      node.querySelectorAll = (sel) => {
        bump(label);
        const list = lightOnlyWalk(node);
        if (sel.startsWith("#")) return list.filter((n) => n.getAttribute("id") === sel.slice(1));
        const m = sel.match(/^\[data-testid="(.+)"\]$/);
        if (m) return list.filter((n) => n.getAttribute("data-testid") === m[1]);
        return list.filter((n) => n.tagName.toLowerCase() === sel.toLowerCase());
      };
      node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
      return node;
    };

    const btn = makeEl("button", { "data-testid": "deep-btn" }, {}, ["Deep"]);
    let cur = btn;
    const depth = 10;
    for (let i = depth - 1; i >= 0; i--) {
      const host = attachLightQsa(makeEl("div", { id: `h${i}` }), `host-${i}`);
      const sr = attachLightQsa({ nodeType: 11, host, children: [cur] }, `sr-${i}`);
      cur._root = sr;
      cur.parentElement = null;
      host.shadowRoot = sr;
      cur = host;
    }
    const body = attachLightQsa(makeEl("body", {}, {}, [cur]), "body");
    const realDoc = {
      nodeType: 9,
      title: "Nested Shadow",
      body,
      children: [body],
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      querySelector: (sel) => body.querySelector(sel),
    };
    globalThis.document = realDoc;

    // 1. Round-trip cssSelectorFor(deepBtn) -> queryOne(...)
    const sel = cssSelectorFor(btn);
    assert.equal(sel, '#h0 >> #h1 >> #h2 >> #h3 >> #h4 >> #h5 >> #h6 >> #h7 >> #h8 >> #h9 >> [data-testid="deep-btn"]');
    assert.equal(queryOne(sel, null, realDoc), btn);

    // 2. Nested Shadow DOM CSS query visits every scope AT MOST ONCE (linear, not O(2^d))
    counts.clear();
    const hits = queryAll("button", null, realDoc);
    assert.deepEqual(hits, [btn]);
    for (const [scope, n] of counts.entries()) {
      assert.equal(n, 1, `scope ${scope} was queried ${n} times (expected 1)`);
    }
  });

  it("enforces maxNodes truncation in buildAriaTree and renders node URLs when includeUrls is true", () => {
    const link = makeEl("a", { href: "https://example.test/info" }, {}, ["Info"]);
    const b1 = makeEl("button", {}, {}, ["One"]);
    const b2 = makeEl("button", {}, {}, ["Two"]);
    const b3 = makeEl("button", {}, {}, ["Three"]);
    makeDoc([link, b1, b2, b3], "Cap Test");

    const full = buildAriaTree(doc.body, {}, new Map());
    assert.equal(full.truncated, undefined);
    assert.doesNotMatch(renderAriaYaml(full.json), /url=/);
    assert.match(renderAriaYaml(full.json, 0, { includeUrls: true }), /url=https:\/\/example\.test\/info/);

    const capped = buildAriaTree(doc.body, { maxNodes: 2 }, new Map());
    assert.equal(capped.truncated, true);
    assert.equal(capped.json.children.length, 2);
  });

  it("installs handoff with closed Shadow DOM and settles timeout when deadline expires", async () => {
    const shadowModes = [];
    const makeDomNode = (tag) => {
      const listeners = new Map();
      return {
        tagName: tag.toUpperCase(),
        style: {},
        attrs: {},
        children: [],
        textContent: "",
        setAttribute(k, v) { this.attrs[k] = String(v); },
        append(...nodes) { this.children.push(...nodes); },
        appendChild(n) { this.children.push(n); },
        remove() {},
        addEventListener(t, fn) { listeners.set(t, fn); },
        attachShadow(opts) {
          shadowModes.push(opts.mode);
          return { appendChild() {} };
        },
      };
    };
    globalThis.document = {
      documentElement: makeDomNode("html"),
      body: makeDomNode("body"),
      createElement: makeDomNode,
    };

    const res = PACKAGED_HANDLERS["handoff-install"]("h-test", "Sign in", Date.now() - 5000);
    assert.equal(res.ok, true);
    assert.deepEqual(shadowModes, ["closed"]);
    assert.equal(await PACKAGED_HANDLERS["handoff-wait"]("h-test", 50), "timeout");
    PACKAGED_HANDLERS["handoff-remove"]("h-test");
  });
});
