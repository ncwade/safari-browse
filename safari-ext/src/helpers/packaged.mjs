// Packaged scripts for tab metadata, numbered visual labels,
// handoff banner UI, and demonstrate action recording.

import { accessibleName, cssSelectorFor, implicitRole, isElementVisible } from "./aria.mjs";
import { collectElementsDeep } from "./selectors.mjs";

const LABEL_SELECTORS = [
  "button",
  "a[href]",
  "input",
  "textarea",
  "select",
  "summary",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="combobox"]',
  '[role="searchbox"]',
  '[role="textbox"]',
  "[onclick]",
  "[contenteditable]",
].join(",");

function labelsHandler(maxLabels = 100) {
  const cap = typeof maxLabels === "number" && maxLabels > 0 ? Math.min(maxLabels, 500) : 100;
  const all = collectElementsDeep(typeof document !== "undefined" ? document : null);
  const candidates = [];
  for (const el of all) {
    if (candidates.length >= cap) break;
    if (!el || typeof el.matches !== "function") continue;
    let matched = false;
    try {
      matched = el.matches(LABEL_SELECTORS);
    } catch {}
    if (!matched || !isElementVisible(el)) continue;
    if (typeof el.getBoundingClientRect === "function" && typeof window !== "undefined") {
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      if (r.right < 0 || r.bottom < 0 || r.left > window.innerWidth || r.top > window.innerHeight) continue;
    }
    candidates.push(el);
  }
  const labels = candidates.map((el, idx) => {
    const r = typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const text = accessibleName(el).slice(0, 80);
    return {
      label: idx + 1,
      role: implicitRole(el) || String(el.tagName || "").toLowerCase(),
      text,
      selector: cssSelectorFor(el),
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
    };
  });
  return { labels };
}

function removeHandoff(id) {
  const map = globalThis.__sbxHandoff;
  if (!map || !map.has(id)) return false;
  const entry = map.get(id);
  map.delete(id);
  if (entry.timer) clearInterval(entry.timer);
  try {
    entry.host?.remove();
  } catch {}
  for (const fn of entry.waiters.splice(0)) fn(entry.outcome || "cancel");
  return true;
}

function installHandoff(id, message, deadline) {
  if (!globalThis.__sbxHandoff) globalThis.__sbxHandoff = new Map();
  removeHandoff(id);
  const host = document.createElement("div");
  host.setAttribute("data-sbx-handoff", String(id));
  host.style.cssText = "position:fixed;top:16px;right:16px;z-index:2147483647;font-family:-apple-system,sans-serif;";
  const root = typeof host.attachShadow === "function" ? host.attachShadow({ mode: "closed" }) : host;
  const card = document.createElement("div");
  card.style.cssText = "background:#18181b;color:#fafafa;border:1px solid #3f3f46;border-radius:10px;padding:12px 14px;box-shadow:0 8px 24px rgba(0,0,0,.35);max-width:320px;font-size:13px;";
  const msgEl = document.createElement("div");
  msgEl.textContent = String(message || "Continue in Safari");
  msgEl.style.cssText = "margin-bottom:10px;line-height:1.35;";
  const row = document.createElement("div");
  row.style.cssText = "display:flex;align-items:center;gap:8px;";
  const contBtn = document.createElement("button");
  contBtn.textContent = "Continue";
  contBtn.style.cssText = "background:#b91c1c;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer;font-weight:600;";
  const cancelBtn = document.createElement("button");
  cancelBtn.textContent = "Cancel";
  cancelBtn.style.cssText = "background:#27272a;color:#e4e4e7;border:1px solid #52525b;border-radius:6px;padding:6px 12px;cursor:pointer;";
  const clockEl = document.createElement("span");
  clockEl.style.cssText = "margin-left:auto;color:#a1a1aa;font-size:11px;font-variant-numeric:tabular-nums;";
  row.append(contBtn, cancelBtn, clockEl);
  card.append(msgEl, row);
  root.appendChild(card);

  const entry = { host, outcome: null, waiters: [], timer: null, deadline: Number(deadline) || 0 };
  const settle = (outcome) => {
    if (entry.outcome) return;
    entry.outcome = outcome;
    for (const fn of entry.waiters.splice(0)) fn(outcome);
  };
  contBtn.addEventListener("click", () => settle("continue"));
  cancelBtn.addEventListener("click", () => settle("cancel"));
  const updateClock = () => {
    if (!entry.deadline) return;
    const left = Math.max(0, Math.ceil((entry.deadline - Date.now()) / 1000));
    clockEl.textContent = `${left}s`;
    if (left <= 0) settle("timeout");
  };
  updateClock();
  if (entry.deadline) entry.timer = setInterval(updateClock, 1000);
  (document.documentElement || document.body)?.appendChild(host);
  globalThis.__sbxHandoff.set(id, entry);
  return { ok: true, id };
}

function waitHandoff(id, ms = 1000) {
  const map = globalThis.__sbxHandoff;
  if (!map || !map.has(id)) return Promise.resolve(null);
  const entry = map.get(id);
  if (entry.outcome) return Promise.resolve(entry.outcome);
  return new Promise((resolve) => {
    const waitMs = Math.max(0, Math.min(Number(ms) || 1000, 30000));
    const finish = (outcome) => {
      clearTimeout(t);
      resolve(outcome);
    };
    const t = setTimeout(() => {
      const idx = entry.waiters.indexOf(finish);
      if (idx >= 0) entry.waiters.splice(idx, 1);
      resolve(entry.outcome || "pending");
    }, waitMs);
    entry.waiters.push(finish);
  });
}

function removeDemonstrate(id) {
  const map = globalThis.__sbxDemo;
  if (!map || !map.has(id)) return false;
  const entry = map.get(id);
  map.delete(id);
  for (const [ev, fn] of entry.listeners) {
    try {
      document.removeEventListener(ev, fn, true);
    } catch {}
  }
  for (const fn of entry.waiters.splice(0)) fn();
  return true;
}

function installDemonstrate(id) {
  if (!globalThis.__sbxDemo) globalThis.__sbxDemo = new Map();
  removeDemonstrate(id);
  const entry = { steps: [], waiters: [], listeners: [] };
  const pushStep = (type, target, includeValue) => {
    if (!target || target.nodeType !== 1) return;
    if (typeof target.closest === "function" && target.closest("[data-sbx-handoff]")) return;
    const step = {
      type,
      selector: cssSelectorFor(target),
      role: implicitRole(target) || String(target.tagName || "").toLowerCase(),
      name: accessibleName(target).slice(0, 80),
      ts: Date.now(),
    };
    if (includeValue && target.value !== undefined) {
      const inputType = String(target.getAttribute?.("type") || target.type || "").toLowerCase();
      step.value = inputType === "password" ? "[redacted]" : String(target.value).slice(0, 200);
    }
    entry.steps.push(step);
    for (const fn of entry.waiters.splice(0)) fn();
  };
  const onClick = (e) => pushStep("click", e.target, false);
  const onChange = (e) => pushStep("change", e.target, true);
  const onSubmit = (e) => pushStep("submit", e.target, false);
  entry.listeners.push(["click", onClick], ["change", onChange], ["submit", onSubmit]);
  for (const [ev, fn] of entry.listeners) {
    document.addEventListener(ev, fn, true);
  }
  globalThis.__sbxDemo.set(id, entry);
  return { ok: true, id };
}

function takeDemonstrate(id, ms = 200) {
  const map = globalThis.__sbxDemo;
  if (!map || !map.has(id)) return Promise.resolve([]);
  const entry = map.get(id);
  if (entry.steps.length > 0 || !ms) return Promise.resolve(entry.steps.splice(0));
  return new Promise((resolve) => {
    const waitMs = Math.max(0, Math.min(Number(ms) || 200, 10000));
    const finish = () => {
      clearTimeout(t);
      resolve(entry.steps.splice(0));
    };
    const t = setTimeout(() => {
      const idx = entry.waiters.indexOf(finish);
      if (idx >= 0) entry.waiters.splice(idx, 1);
      resolve(entry.steps.splice(0));
    }, waitMs);
    entry.waiters.push(finish);
  });
}

export const PACKAGED_HANDLERS = Object.freeze({
  "tab-info": () => [typeof location !== "undefined" ? location.href : "", typeof document !== "undefined" ? document.title || "" : ""],
  labels: labelsHandler,
  "handoff-install": installHandoff,
  "handoff-wait": waitHandoff,
  "handoff-remove": removeHandoff,
  "demonstrate-install": installDemonstrate,
  "demonstrate-take": takeDemonstrate,
  "demonstrate-remove": removeDemonstrate,
});
