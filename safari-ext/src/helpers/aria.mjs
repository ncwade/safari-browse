// ARIA accessibility tree, accessible name, visibility, and CSS selector helpers.
// Runs inside Safari/WKWebView isolated content-script worlds and lightweight Node mock DOMs.

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH"]);
const FORM_CONTROL_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON", "OUTPUT", "METER", "PROGRESS"]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "switch",
  "tab",
  "slider",
  "spinbutton",
  "treeitem",
]);

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function getAttr(el, name) {
  if (!el || typeof el.getAttribute !== "function") return null;
  const val = el.getAttribute(name);
  return val === null || val === undefined ? null : String(val);
}

function hasAttr(el, name) {
  if (!el) return false;
  if (typeof el.hasAttribute === "function") return el.hasAttribute(name);
  return getAttr(el, name) !== null;
}

function tagNameOf(el) {
  return el && typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
}

function isShadowRootLike(node) {
  if (!node || typeof node !== "object") return false;
  if (typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot) return true;
  return node.nodeType === 11 && Boolean(node.host);
}

function cssEscapeSimple(value) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(String(value));
  }
  return String(value).replace(/([^\w-])/g, "\\$1");
}

function getByIdInScope(el, id) {
  if (!id) return null;
  const root = typeof el?.getRootNode === "function" ? el.getRootNode() : null;
  if (root && typeof root.getElementById === "function") {
    const found = root.getElementById(id);
    if (found) return found;
  }
  if (root && typeof root.querySelector === "function") {
    try {
      const found = root.querySelector(`#${cssEscapeSimple(id)}`);
      if (found) return found;
    } catch {}
  }
  if (typeof document !== "undefined" && typeof document.getElementById === "function") {
    return document.getElementById(id);
  }
  return null;
}

function findLabelsForControl(el) {
  const labels = [];
  if (!el) return labels;
  if (el.labels && typeof el.labels.length === "number") {
    for (let i = 0; i < el.labels.length; i++) labels.push(el.labels[i]);
    if (labels.length > 0) return labels;
  }
  const id = getAttr(el, "id");
  const root = (typeof el.getRootNode === "function" ? el.getRootNode() : null) ||
    (typeof document !== "undefined" ? document : null);
  if (id && root && typeof root.querySelectorAll === "function") {
    try {
      const matched = root.querySelectorAll(`label[for="${cssEscapeSimple(id)}"]`);
      for (let i = 0; i < matched.length; i++) labels.push(matched[i]);
    } catch {}
  }
  let cur = el.parentElement;
  while (cur) {
    if (tagNameOf(cur) === "LABEL") {
      if (!labels.includes(cur)) labels.push(cur);
      break;
    }
    cur = cur.parentElement;
  }
  return labels;
}

function visibleTextOf(el, depth = 0) {
  if (!el || depth > 8) return "";
  if (el.nodeType === 3) return el.nodeValue || "";
  if (el.nodeType !== 1 && !isShadowRootLike(el)) {
    if (typeof el.textContent === "string") return el.textContent;
    return "";
  }
  if (el.nodeType === 1) {
    const tag = tagNameOf(el);
    if (SKIP_TAGS.has(tag)) return "";
    if (getAttr(el, "aria-hidden") === "true") return "";
    if (el.hidden || hasAttr(el, "hidden")) return "";
  }
  const children = el.childNodes;
  if (children && typeof children.length === "number" && children.length > 0) {
    const parts = [];
    for (let i = 0; i < children.length; i++) {
      const t = visibleTextOf(children[i], depth + 1);
      if (t) parts.push(t);
    }
    if (el.shadowRoot) {
      const st = visibleTextOf(el.shadowRoot, depth + 1);
      if (st) parts.push(st);
    }
    return parts.join(" ");
  }
  if (el.shadowRoot) return visibleTextOf(el.shadowRoot, depth + 1);
  return typeof el.textContent === "string" ? el.textContent : "";
}

export function isElementVisible(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isConnected === false) return false;
  if (el.hidden || hasAttr(el, "hidden") || hasAttr(el, "inert")) return false;
  if (getAttr(el, "aria-hidden") === "true") return false;
  const tag = tagNameOf(el);
  if (SKIP_TAGS.has(tag)) return false;
  if (tag === "INPUT" && String(getAttr(el, "type") || el.type || "").toLowerCase() === "hidden") {
    return false;
  }
  if (typeof getComputedStyle === "function") {
    try {
      const cs = getComputedStyle(el);
      if (cs && (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") === 0)) {
        return false;
      }
    } catch {}
  }
  if (typeof el.getBoundingClientRect === "function") {
    const r = el.getBoundingClientRect();
    if (r && (r.width <= 0 || r.height <= 0)) return false;
  }
  return true;
}

const TAG_ROLE = {
  __proto__: null,
  BUTTON: "button",
  SUMMARY: "button",
  TEXTAREA: "textbox",
  OPTION: "option",
  IMG: "img",
  NAV: "navigation",
  MAIN: "main",
  HEADER: "banner",
  FOOTER: "contentinfo",
  ASIDE: "complementary",
  FORM: "form",
  ARTICLE: "article",
  UL: "list",
  OL: "list",
  MENU: "list",
  LI: "listitem",
  TABLE: "table",
  TR: "row",
  TD: "cell",
  DIALOG: "dialog",
};

const INPUT_TYPE_ROLE = {
  __proto__: null,
  button: "button",
  submit: "button",
  reset: "button",
  image: "button",
  checkbox: "checkbox",
  radio: "radio",
  search: "searchbox",
  number: "spinbutton",
  range: "slider",
  hidden: "",
};

export function implicitRole(el) {
  if (!el || el.nodeType !== 1) return "";
  const explicit = getAttr(el, "role");
  if (explicit) {
    const first = explicit.trim().split(/\s+/)[0].toLowerCase();
    if (first) return first;
  }
  const tag = tagNameOf(el);
  if (tag in TAG_ROLE) return TAG_ROLE[tag];
  if (tag === "A") return hasAttr(el, "href") ? "link" : "";
  if (tag === "SELECT") {
    const multiple = Boolean(el.multiple) || hasAttr(el, "multiple");
    const size = Number(getAttr(el, "size") || el.size || 1);
    return multiple || size > 1 ? "listbox" : "combobox";
  }
  if (tag === "INPUT") {
    const type = String(getAttr(el, "type") || el.type || "text").toLowerCase();
    if (type in INPUT_TYPE_ROLE) return INPUT_TYPE_ROLE[type];
    return hasAttr(el, "list") ? "combobox" : "textbox";
  }
  if (/^H[1-6]$/.test(tag)) return "heading";
  if (tag === "SECTION") return rawNameHint(el) ? "region" : "";
  if (tag === "TH") return getAttr(el, "scope") === "row" ? "rowheader" : "columnheader";
  return "";
}

function rawNameHint(el) {
  return normalizeText(getAttr(el, "aria-label") || getAttr(el, "aria-labelledby") || getAttr(el, "title") || "");
}

export function accessibleName(el) {
  if (!el || el.nodeType !== 1) return "";
  const labelledBy = getAttr(el, "aria-labelledby");
  if (labelledBy) {
    const parts = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => {
        const ref = getByIdInScope(el, id);
        return ref ? normalizeText(visibleTextOf(ref)) : "";
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }
  const ariaLabel = getAttr(el, "aria-label");
  if (ariaLabel && normalizeText(ariaLabel)) return normalizeText(ariaLabel);

  const tag = tagNameOf(el);
  if (FORM_CONTROL_TAGS.has(tag)) {
    const labels = findLabelsForControl(el);
    if (labels.length > 0) {
      const joined = normalizeText(labels.map((l) => visibleTextOf(l)).join(" "));
      if (joined) return joined;
    }
  }
  if (tag === "FIELDSET" && typeof el.querySelector === "function") {
    const legend = el.querySelector("legend");
    if (legend) {
      const lt = normalizeText(visibleTextOf(legend));
      if (lt) return lt;
    }
  }
  if (tag === "IMG" || tag === "AREA" || (tag === "INPUT" && String(getAttr(el, "type") || "").toLowerCase() === "image")) {
    const alt = getAttr(el, "alt");
    if (alt !== null && normalizeText(alt)) return normalizeText(alt);
  }
  if (tag === "INPUT") {
    const type = String(getAttr(el, "type") || el.type || "text").toLowerCase();
    if (type === "button" || type === "submit" || type === "reset") {
      const val = el.value ?? getAttr(el, "value");
      if (val && normalizeText(val)) return normalizeText(val);
    }
    const ph = getAttr(el, "placeholder");
    if (ph && normalizeText(ph)) return normalizeText(ph);
    const title = getAttr(el, "title");
    if (title && normalizeText(title)) return normalizeText(title);
    return "";
  }
  if (tag === "TEXTAREA") {
    const ph = getAttr(el, "placeholder");
    if (ph && normalizeText(ph)) return normalizeText(ph);
    const title = getAttr(el, "title");
    if (title && normalizeText(title)) return normalizeText(title);
    return "";
  }
  if (tag === "SELECT") {
    const title = getAttr(el, "title");
    if (title && normalizeText(title)) return normalizeText(title);
    return "";
  }
  const text = normalizeText(visibleTextOf(el));
  if (text && (tag === "BUTTON" || tag === "A" || tag === "SUMMARY" || tag === "OPTION" || /^H[1-6]$/.test(tag) || tag === "TH" || tag === "TD" || tag === "LI" || getAttr(el, "role"))) {
    return text.slice(0, 200);
  }
  const title = getAttr(el, "title");
  if (title && normalizeText(title)) return normalizeText(title);
  return text ? text.slice(0, 200) : "";
}

export function cssSelectorFor(el) {
  if (!el || el.nodeType !== 1) return "";
  const localPath = (node, scope) => {
    const id = getAttr(node, "id");
    if (id) return `#${cssEscapeSimple(id)}`;
    for (const attr of ["data-testid", "data-test-id", "data-test"]) {
      const v = getAttr(node, attr);
      if (v) return `[${attr}="${cssEscapeSimple(v)}"]`;
    }
    const tag = tagNameOf(node).toLowerCase() || "*";
    const nameAttr = getAttr(node, "name");
    if (nameAttr) return `${tag}[name="${cssEscapeSimple(nameAttr)}"]`;
    const parent = node.parentElement;
    if (!parent) {
      if (isShadowRootLike(scope) && scope.children) {
        const siblings = Array.from(scope.children).filter((c) => tagNameOf(c) === tagNameOf(node));
        return `${tag}:nth-of-type(${Math.max(1, siblings.indexOf(node) + 1)})`;
      }
      return tag;
    }
    const siblings = parent.children
      ? Array.from(parent.children).filter((c) => tagNameOf(c) === tagNameOf(node))
      : [node];
    const idx = Math.max(1, siblings.indexOf(node) + 1);
    return `${localPath(parent, scope)} > ${tag}:nth-of-type(${idx})`;
  };
  const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
  if (isShadowRootLike(root) && root.host) {
    return `${cssSelectorFor(root.host)} >> ${localPath(el, root)}`;
  }
  return localPath(el, typeof document !== "undefined" ? document : null);
}

function isInteractiveElement(el, role) {
  if (INTERACTIVE_ROLES.has(role)) return true;
  if (hasAttr(el, "onclick") || el.isContentEditable) return true;
  const ti = getAttr(el, "tabindex");
  return ti !== null && Number(ti) >= 0;
}

function storeRef(refMap, el, state) {
  const id = `e${state.nextRef++}`;
  if (refMap instanceof Map) {
    refMap.set(id, typeof WeakRef === "function" ? new WeakRef(el) : { deref: () => el });
  }
  return id;
}

function makeAriaNode(el, role, opts, refMap, state) {
  const name = accessibleName(el);
  const node = { role };
  if (name) node.name = name;
  const tag = tagNameOf(el);
  if (/^H[1-6]$/.test(tag)) {
    node.level = Number(tag[1]);
  } else if (role === "heading" && getAttr(el, "aria-level")) {
    node.level = Number(getAttr(el, "aria-level"));
  }
  if (role === "checkbox" || role === "radio" || role === "switch") {
    const checked = el.checked === true || getAttr(el, "aria-checked") === "true";
    if (checked) node.checked = true;
  }
  if (el.disabled === true || getAttr(el, "aria-disabled") === "true") node.disabled = true;
  const expanded = getAttr(el, "aria-expanded");
  if (expanded === "true" || expanded === "false") node.expanded = expanded === "true";
  const selected = getAttr(el, "aria-selected") ?? (el.selected === true ? "true" : null);
  if (selected === "true") node.selected = true;
  const pressed = getAttr(el, "aria-pressed");
  if (pressed === "true" || pressed === "false") node.pressed = pressed === "true";
  if (tag === "A" && getAttr(el, "href")) node.url = getAttr(el, "href");
  if ((tag === "INPUT" && role !== "button" && role !== "checkbox" && role !== "radio") || tag === "TEXTAREA" || tag === "SELECT") {
    const type = String(getAttr(el, "type") || el.type || "").toLowerCase();
    if (type !== "password" && el.value !== undefined && el.value !== "") {
      node.value = String(el.value).slice(0, 120);
    }
  }
  const interactive = isInteractiveElement(el, role);
  if (interactive || (opts.refsForAll && role !== "text")) {
    node.ref = storeRef(refMap, el, state);
  } else if (role === "heading" || role === "img" || role === "region" || role === "dialog") {
    node.ref = storeRef(refMap, el, state);
  }
  return node;
}

export function buildAriaTree(rootEl, opts = {}, refMap = new Map()) {
  const options = opts && typeof opts === "object" ? opts : {};
  const maxDepth = typeof options.depth === "number" && options.depth > 0 ? options.depth : 16;
  const maxNodes = typeof options.maxNodes === "number" && options.maxNodes > 0 ? options.maxNodes : 10000;
  const interactiveOnly = Boolean(options.interactive);
  const compact = Boolean(options.compact);
  let nextRef = 1;
  if (options.mergeRefs && refMap instanceof Map) {
    for (const key of refMap.keys()) {
      const m = typeof key === "string" ? key.match(/^e(\d+)$/) : null;
      if (m) {
        const n = Number(m[1]);
        if (n >= nextRef) nextRef = n + 1;
      }
    }
  }
  const state = { nextRef, nodeCount: 0, truncated: false };

  const visitChildren = (parent, depth) => {
    const out = [];
    if (!parent || depth > maxDepth || state.truncated) return out;
    const kids = parent.children;
    if (kids && typeof kids.length === "number") {
      for (let i = 0; i < kids.length; i++) {
        if (state.truncated) break;
        out.push(...visitElement(kids[i], depth));
      }
    }
    if (parent.shadowRoot && !state.truncated) {
      out.push(...visitChildren(parent.shadowRoot, depth));
    }
    return out;
  };

  const visitElement = (el, depth) => {
    if (!el || state.truncated || !isElementVisible(el)) return [];
    const role = implicitRole(el);
    if (role === "none" || role === "presentation") {
      return visitChildren(el, depth);
    }
    const interactive = role ? isInteractiveElement(el, role) : false;
    const emitSelf = Boolean(role) && (!interactiveOnly || interactive);
    if (emitSelf) {
      if (state.nodeCount >= maxNodes) {
        state.truncated = true;
        return [];
      }
      state.nodeCount++;
    }
    const children = visitChildren(el, role ? depth + 1 : depth);
    if (!emitSelf) return children;
    const node = makeAriaNode(el, role, options, refMap, state);
    if (children.length > 0) {
      if (compact && !interactive && !node.name && children.length === 1) {
        return children;
      }
      node.children = children;
    }
    return [node];
  };

  const root = rootEl || (typeof document !== "undefined" ? document.body || document.documentElement : null);
  const title = typeof document !== "undefined" && document.title ? document.title : "";
  const docChildren = root ? visitChildren(root, 1) : [];
  const json = title ? { role: "document", name: title, children: docChildren } : { role: "document", children: docChildren };
  return state.truncated ? { json, truncated: true } : { json };
}

export function renderAriaYaml(node, indent = 0, opts = {}) {
  if (!node) return "";
  if (Array.isArray(node)) {
    return node.map((item) => renderAriaYaml(item, indent, opts)).filter(Boolean).join("\n");
  }
  if (typeof node !== "object" || typeof node.role !== "string") return "";
  const includeUrls = Boolean(opts && opts.includeUrls);
  const pad = "  ".repeat(indent);
  let line = `${pad}- ${node.role}`;
  if (typeof node.name === "string" && node.name.length > 0) {
    line += ` ${JSON.stringify(node.name)}`;
  }
  const attrs = [];
  if (node.level) attrs.push(`level=${node.level}`);
  if (node.checked) attrs.push("checked");
  if (node.disabled) attrs.push("disabled");
  if (node.expanded !== undefined) attrs.push(`expanded=${node.expanded}`);
  if (node.selected) attrs.push("selected");
  if (node.pressed !== undefined) attrs.push(`pressed=${node.pressed}`);
  if (typeof node.ref === "string" && node.ref.length > 0) attrs.push(`ref=${node.ref}`);
  if (includeUrls && typeof node.url === "string" && node.url.length > 0) attrs.push(`url=${node.url}`);
  if (attrs.length > 0) line += ` [${attrs.join("] [")}]`;
  if (node.value !== undefined && node.value !== "") {
    line += `: ${String(node.value)}`;
  }
  const lines = [line];
  if (Array.isArray(node.children) && node.children.length > 0) {
    for (const child of node.children) {
      const rendered = renderAriaYaml(child, indent + 1, opts);
      if (rendered) lines.push(rendered);
    }
  }
  return lines.join("\n");
}

export function buildCaptureResult(rootEl, settings = {}, refMap = null) {
  const maxCandidates = typeof settings.maxCandidates === "number" && settings.maxCandidates > 0 ? settings.maxCandidates : 250;
  const root = rootEl || (typeof document !== "undefined" ? document.body || document.documentElement : null);
  const entries = [];
  const visit = (parent) => {
    if (!parent || entries.length >= maxCandidates) return;
    const kids = parent.children;
    if (kids && typeof kids.length === "number") {
      for (let i = 0; i < kids.length && entries.length < maxCandidates; i++) {
        const el = kids[i];
        if (!isElementVisible(el)) continue;
        const role = implicitRole(el);
        const interactive = isInteractiveElement(el, role);
        const name = accessibleName(el);
        if (interactive || (role && (name || role === "heading" || role === "img"))) {
          const r = typeof el.getBoundingClientRect === "function"
            ? el.getBoundingClientRect()
            : { left: 0, top: 0, width: 0, height: 0 };
          let ref = null;
          if (refMap instanceof Map && interactive) {
            for (const [k, v] of refMap.entries()) {
              const target = v && typeof v.deref === "function" ? v.deref() : v;
              if (target === el) {
                ref = k;
                break;
              }
            }
          }
          entries.push({
            role: role || tagNameOf(el).toLowerCase(),
            name: name || null,
            tag: tagNameOf(el).toLowerCase(),
            selector: cssSelectorFor(el),
            ref,
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
            visible: true,
            interactive,
          });
        }
        visit(el);
      }
    }
    if (parent.shadowRoot && entries.length < maxCandidates) visit(parent.shadowRoot);
  };
  visit(root);
  return { entries };
}
