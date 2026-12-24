// Selector engine supporting CSS (Shadow DOM piercing), aria-ref, role, text, label,
// attr, testid, xpath, `>>` chains, and Playwright-style filter steps.

import { accessibleName, implicitRole, isElementVisible } from "./aria.mjs";

export function collectElementsDeep(root) {
  const out = [];
  const start = root || (typeof document !== "undefined" ? document : null);
  if (!start) return out;
  const visit = (node) => {
    if (!node) return;
    if (node.shadowRoot) visit(node.shadowRoot);
    const kids = node.children;
    if (kids && typeof kids.length === "number") {
      for (let i = 0; i < kids.length; i++) {
        const el = kids[i];
        out.push(el);
        visit(el);
      }
    }
  };
  visit(start);
  return out;
}

function splitChain(selector) {
  const parts = [];
  let cur = "";
  let quote = null;
  let bracket = 0;
  let inRegex = false;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < selector.length) cur += selector[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (inRegex) {
      cur += ch;
      if (ch === "\\" && i + 1 < selector.length) cur += selector[++i];
      else if (ch === "/") inRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[") {
      bracket++;
      cur += ch;
    } else if (ch === "]" && bracket > 0) {
      bracket--;
      cur += ch;
    } else if (ch === "/" && bracket === 0 && (cur.trim().endsWith("=") || cur.trim().endsWith("("))) {
      inRegex = true;
      cur += ch;
    } else if (ch === ">" && selector[i + 1] === ">" && bracket === 0) {
      const trimmed = cur.trim();
      if (trimmed) parts.push(trimmed);
      cur = "";
      i++;
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseMatcher(raw) {
  const s = String(raw || "").trim();
  if (s.startsWith("/")) {
    const lastSlash = s.lastIndexOf("/");
    if (lastSlash > 0) {
      try {
        const re = new RegExp(s.slice(1, lastSlash), s.slice(lastSlash + 1));
        return (val) => re.test(String(val ?? ""));
      } catch {}
    }
  }
  const quoted = s.match(/^"((?:\\.|[^"\\])*)"([is])?$/s) || s.match(/^'((?:\\.|[^'\\])*)'([is])?$/s);
  if (quoted) {
    let text = quoted[1];
    try {
      text = quoted[1].replace(/\\(["'\\nrt])/g, (_m, c) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c));
    } catch {}
    const exact = quoted[2] === "s";
    if (exact) return (val) => String(val ?? "").trim() === text;
    const want = text.toLowerCase();
    return (val) => String(val ?? "").toLowerCase().includes(want);
  }
  const want = s.toLowerCase();
  return (val) => String(val ?? "").toLowerCase().includes(want);
}

function parseExactTextMatcher(raw) {
  const s = String(raw || "").trim();
  if (s.startsWith("/")) return parseMatcher(s);
  const quoted = s.match(/^"((?:\\.|[^"\\])*)"([is])?$/s) || s.match(/^'((?:\\.|[^'\\])*)'([is])?$/s);
  if (quoted) {
    const text = quoted[1].replace(/\\(["'\\nrt])/g, (_m, c) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c));
    if (quoted[2] === "s") return (val) => String(val ?? "").trim() === text;
    const want = text.toLowerCase();
    return (val) => String(val ?? "").toLowerCase().includes(want);
  }
  const want = s.toLowerCase();
  return (val) => String(val ?? "").toLowerCase().includes(want);
}

function parseBracketAttrs(raw) {
  const attrs = {};
  const re = /\[([a-zA-Z0-9_-]+)(?:=((?:"(?:\\.|[^"\\])*"[is]?|'(?:\\.|[^'\\])*'[is]?|\/(?:\\.|[^/\\])*\/[a-z]*|[^\]]*)))?\]/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : "true";
  }
  return attrs;
}

function decodeJsonOrRaw(raw) {
  const s = String(raw || "").trim();
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {}
  }
  return s;
}

function dedupe(elements) {
  const seen = new Set();
  const out = [];
  for (const el of elements) {
    if (el && !seen.has(el)) {
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

function cssMatchWithin(roots, cssSel) {
  const out = [];
  const visitedScopes = new Set();
  const queryScope = (scope) => {
    if (!scope || visitedScopes.has(scope) || typeof scope.querySelectorAll !== "function") return;
    visitedScopes.add(scope);
    try {
      const list = scope.querySelectorAll(cssSel);
      for (let i = 0; i < list.length; i++) out.push(list[i]);
    } catch {}
  };
  for (const root of roots) {
    if (!root) continue;
    queryScope(root);
    if (root.shadowRoot) queryScope(root.shadowRoot);
    const deep = collectElementsDeep(root);
    for (const el of deep) {
      if (el.shadowRoot) queryScope(el.shadowRoot);
    }
  }
  return dedupe(out);
}

function roleMatches(el, roleSpec) {
  const bracketIdx = roleSpec.indexOf("[");
  const targetRole = (bracketIdx >= 0 ? roleSpec.slice(0, bracketIdx) : roleSpec).trim().toLowerCase();
  const attrs = bracketIdx >= 0 ? parseBracketAttrs(roleSpec.slice(bracketIdx)) : {};
  const includeHidden = attrs["include-hidden"] === "true";
  if (!includeHidden && !isElementVisible(el)) return false;
  if (implicitRole(el) !== targetRole) return false;

  if (attrs.name !== undefined && !parseMatcher(attrs.name)(accessibleName(el))) return false;
  if (attrs.level !== undefined) {
    const tag = String(el.tagName || "").toUpperCase();
    const lvl = /^H[1-6]$/.test(tag) ? Number(tag[1]) : Number(el.getAttribute?.("aria-level") || 0);
    if (lvl !== Number(attrs.level)) return false;
  }
  if (attrs.checked !== undefined) {
    const want = attrs.checked === "true";
    const actual = el.checked === true || el.getAttribute?.("aria-checked") === "true";
    if (actual !== want) return false;
  }
  if (attrs.disabled !== undefined) {
    const want = attrs.disabled === "true";
    const actual = el.disabled === true || el.getAttribute?.("aria-disabled") === "true";
    if (actual !== want) return false;
  }
  if (attrs.pressed !== undefined) {
    const want = attrs.pressed === "true";
    if ((el.getAttribute?.("aria-pressed") === "true") !== want) return false;
  }
  if (attrs.selected !== undefined) {
    const want = attrs.selected === "true";
    const actual = el.selected === true || el.getAttribute?.("aria-selected") === "true";
    if (actual !== want) return false;
  }
  if (attrs.expanded !== undefined) {
    const want = attrs.expanded === "true";
    if ((el.getAttribute?.("aria-expanded") === "true") !== want) return false;
  }
  return true;
}

function labelMatches(el, matcher) {
  const tag = String(el.tagName || "").toUpperCase();
  if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && tag !== "BUTTON" && !el.isContentEditable) {
    return false;
  }
  return matcher(accessibleName(el));
}

function elementText(el) {
  return String(el?.innerText ?? el?.textContent ?? "");
}

function candidatesFromRoots(roots) {
  const out = [];
  for (const r of roots) {
    out.push(...collectElementsDeep(r));
  }
  return dedupe(out);
}

const matchTextStep = (current, raw) => {
  const matcher = parseExactTextMatcher(raw);
  const all = candidatesFromRoots(current).filter((el) => isElementVisible(el) && matcher(elementText(el)));
  // Prefer deepest matching elements so containers aren't duplicated above the target node.
  const matched = new Set(all);
  return all.filter((el) => {
    const kids = el.children;
    if (!kids) return true;
    for (let i = 0; i < kids.length; i++) {
      if (matched.has(kids[i])) return false;
    }
    return true;
  });
};

const matchAttrStep = (current, raw) => {
  const entries = Object.entries(parseBracketAttrs(raw));
  if (entries.length === 0) return [];
  return candidatesFromRoots(current).filter((el) =>
    entries.every(([k, rawVal]) => parseMatcher(rawVal)(el.getAttribute?.(k) ?? "")),
  );
};

const matchRoleStep = (current, spec) =>
  candidatesFromRoots(current).filter((el) => roleMatches(el, spec));

const matchDirectAttr = (attr) => (current, raw) => {
  const want = raw.replace(/^["']|["']$/g, "");
  return candidatesFromRoots(current).filter((el) => el.getAttribute?.(attr) === want);
};

const STEP_HANDLERS = [
  ["aria-ref=", (current, raw, refMap) => {
    const id = raw.trim();
    if (refMap instanceof Map && refMap.has(id)) {
      const wr = refMap.get(id);
      const el = wr && typeof wr.deref === "function" ? wr.deref() : wr;
      return el && el.isConnected !== false ? [el] : [];
    }
    return [];
  }],
  ["xpath=", (current, expr) => {
    const out = [];
    if (typeof document !== "undefined" && typeof document.evaluate === "function") {
      for (const root of current) {
        try {
          const snap = document.evaluate(expr, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < snap.snapshotLength; i++) {
            const n = snap.snapshotItem(i);
            if (n && n.nodeType === 1) out.push(n);
          }
        } catch {}
      }
    }
    return dedupe(out);
  }],
  ["nth=", (current, raw) => {
    const idx = parseInt(raw, 10);
    if (!Number.isFinite(idx)) return [];
    const real = idx < 0 ? current.length + idx : idx;
    return real >= 0 && real < current.length ? [current[real]] : [];
  }],
  ["visible=", (current, raw) => {
    const want = raw.trim().toLowerCase() !== "false";
    return current.filter((el) => isElementVisible(el) === want);
  }],
  ["internal:has-text=", (current, raw) => {
    const matcher = parseExactTextMatcher(raw);
    return current.filter((el) => matcher(elementText(el)));
  }],
  ["internal:has-not-text=", (current, raw) => {
    const matcher = parseExactTextMatcher(raw);
    return current.filter((el) => !matcher(elementText(el)));
  }],
  ["internal:has=", (current, raw, refMap) => {
    const inner = decodeJsonOrRaw(raw);
    return current.filter((el) => queryAll(inner, refMap, el).length > 0);
  }],
  ["internal:has-not=", (current, raw, refMap) => {
    const inner = decodeJsonOrRaw(raw);
    return current.filter((el) => queryAll(inner, refMap, el).length === 0);
  }],
  ["internal:chain=", (current, raw, refMap) => {
    const inner = decodeJsonOrRaw(raw);
    return dedupe(current.flatMap((el) => queryAll(inner, refMap, el)));
  }],
  ["internal:and=", (current, raw, refMap) => {
    const inner = decodeJsonOrRaw(raw);
    const rhs = new Set(queryAll(inner, refMap, typeof document !== "undefined" ? document : null));
    return current.filter((el) => rhs.has(el));
  }],
  ["internal:or=", (current, raw, refMap) => {
    const inner = decodeJsonOrRaw(raw);
    return dedupe([...current, ...queryAll(inner, refMap, typeof document !== "undefined" ? document : null)]);
  }],
  ["role=", matchRoleStep],
  ["internal:role=", matchRoleStep],
  ["text=", matchTextStep],
  ["internal:text=", matchTextStep],
  ["internal:label=", (current, raw) => {
    const matcher = parseExactTextMatcher(raw);
    return candidatesFromRoots(current).filter((el) => labelMatches(el, matcher));
  }],
  ["internal:testid=", matchAttrStep],
  ["internal:attr=", matchAttrStep],
  ["id=", matchDirectAttr("id")],
  ["data-testid=", matchDirectAttr("data-testid")],
  ["css=", (current, cssSel) => cssMatchWithin(current, cssSel)],
];

function evalStep(current, step, refMap) {
  if (step === "internal:control=enter-frame") {
    return current.map((el) => el.contentDocument || el).filter(Boolean);
  }
  for (const [prefix, fn] of STEP_HANDLERS) {
    if (step.startsWith(prefix)) {
      return fn(current, step.slice(prefix.length), refMap);
    }
  }
  return cssMatchWithin(current, step);
}

export function queryAll(selector, refMap = null, root = null) {
  const raw = String(selector || "").trim();
  if (!raw) return [];
  const baseRoot = root || (typeof document !== "undefined" ? document : null);
  if (!baseRoot) return [];
  const steps = splitChain(raw);
  let current = [baseRoot];
  for (let i = 0; i < steps.length; i++) {
    current = evalStep(current, steps[i], refMap);
    if (current.length === 0) return [];
  }
  return dedupe(current);
}

export function queryOne(selector, refMap = null, root = null) {
  const hits = queryAll(selector, refMap, root);
  return hits.length > 0 ? hits[0] : null;
}
