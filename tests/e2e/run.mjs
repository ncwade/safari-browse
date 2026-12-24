#!/usr/bin/env node
/**
 * End-to-end test suite for safari-browse.
 *
 * Spawns the compiled `safari-browse serve` daemon, connects two mock Safari
 * native-messaging profiles ("work" and "personal") over the real Unix domain
 * socket using the exact wire protocol, and exercises CLI, HTTP auth boundary,
 * multi-profile routing/collision, policy enforcement, overlays, files sandbox,
 * network tuple/redirectOf redaction, overlays, and MCP stdio.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function findBinary() {
  const candidates = [
    process.env.SAFARI_BROWSE_BIN,
    path.join(REPO_ROOT, "dist", "safari-browse"),
    path.join(REPO_ROOT, "safari-browse"),
    path.join(REPO_ROOT, "target", "release", "safari-browse"),
    path.join(REPO_ROOT, "target", "debug", "safari-browse"),
    path.join(REPO_ROOT, "app", "safari-browse"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`Could not find compiled safari-browse binary. Checked:\n${candidates.join("\n")}`);
}

async function pickFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

function sendUnixLine(socketPath, msg, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`Unix socket timeout waiting for reply to ${msg.type}`));
      }
    }, timeoutMs);
    sock.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buf.slice(0, nl);
        sock.end();
        try {
          resolve(JSON.parse(line));
        } catch {
          reject(new Error(`Invalid JSON from relay: ${line}`));
        }
      }
    });
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
  });
}

const PNG_A = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_B = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

class MockSafariProfile {
  constructor(socketPath, profileId, profileName) {
    this.socketPath = socketPath;
    this.profileId = profileId;
    this.profileName = profileName;
    this.stopped = false;
    this.nextTabId = profileId.startsWith("work") ? 101 : 201;
    this.forcedNextTabId = null;
    this.tabs = new Map();
    this.rpcLog = [];
    this.overlayCalls = [];
    this.overlayPollCount = 0;
    this.overlayResult = "continue";
    this.demoInstallFailRemaining = 0;
    this.demoInstallSkipCount = 0;
    this.handoffReturnNullOnce = false;
    this.labelsValue = [{ label: 1, role: "button", text: "Submit", selector: "button[type=submit]", rect: [0, 0, 10, 10] }];
    this.pingOverride = null;
    this.screenshotUrlOverride = null;
    this.nextEventSeq = 1;
    this.demoStepSent = false;
    this.netActive = new Set();
    this.netEntries = [];
    const initialTab = this.nextTabId++;
    this.tabs.set(initialTab, {
      id: initialTab,
      tab: initialTab,
      url: `https://${profileName.toLowerCase()}.example.com/`,
      title: `${profileName} Home`,
      active: true,
      windowId: 1,
    });
  }

  async connect() {
    const hello = await sendUnixLine(this.socketPath, {
      type: "hello",
      profileId: this.profileId,
      profileName: this.profileName,
      browser: "Safari",
      browserVersion: "18.2",
      capabilities: ["evalMain", "webRequest", "upload", "visibleCapture"],
      helpersVersion: "safari-webext-v1",
    });
    assert.equal(hello.type, "hello_ok", `expected hello_ok, got ${JSON.stringify(hello)}`);
    this.loopPromise = this.pollLoop();
  }

  stop() {
    this.stopped = true;
  }

  async emitEvent(event, params) {
    return await sendUnixLine(this.socketPath, {
      type: "event",
      profileId: this.profileId,
      seq: this.nextEventSeq++,
      event,
      params,
    });
  }

  async pollLoop() {
    while (!this.stopped) {
      let msg;
      try {
        msg = await sendUnixLine(this.socketPath, { type: "poll", profileId: this.profileId, timeoutMs: 2000 }, 5000);
      } catch {
        if (this.stopped) break;
        await sleep(50);
        continue;
      }
      if (!msg || msg.type === "noop") continue;
      if (msg.type === "rpc") {
        this.rpcLog.push({ method: msg.method, params: msg.params });
        try {
          const result = this.handleRpc(msg.method, msg.params || {});
          await sendUnixLine(this.socketPath, {
            type: "reply",
            profileId: this.profileId,
            id: msg.id,
            ok: true,
            result,
          });
        } catch (err) {
          await sendUnixLine(this.socketPath, {
            type: "reply",
            profileId: this.profileId,
            id: msg.id,
            ok: false,
            error: { code: err.code || "protocol", message: String(err.message || err) },
          });
        }
      }
    }
  }

  handleOverlayScript(params) {
    const script = params.script;
    const args = Array.isArray(params.args) ? params.args : [];
    this.overlayCalls.push({ script, args, awaitPromise: !!params.awaitPromise });
    if (script === "handoff-install") {
      this.overlayPollCount = 0;
      return { ok: true, result: { value: true } };
    }
    if (script === "handoff-wait") {
      this.overlayPollCount++;
      if (this.handoffReturnNullOnce) {
        this.handoffReturnNullOnce = false;
        return { ok: true, result: { value: null } };
      }
      if (this.overlayResult === "timeout" || this.overlayResult === "unexpected") {
        return { ok: true, result: { value: this.overlayResult === "timeout" ? "timeout" : "error" } };
      }
      const val = this.overlayPollCount === 1 ? "pending" : this.overlayResult;
      return { ok: true, result: { value: val } };
    }
    if (script === "labels") {
      return {
        ok: true,
        result: {
          value: {
            labels: this.labelsValue,
          },
        },
      };
    }
    if (script === "handoff-remove" || script === "demonstrate-remove") {
      return { ok: true, result: { value: true } };
    }
    if (script === "demonstrate-install") {
      if (this.demoInstallSkipCount > 0) {
        this.demoInstallSkipCount--;
      } else if (this.demoInstallFailRemaining > 0) {
        this.demoInstallFailRemaining--;
        const e = new Error("transient demonstrate install failure");
        e.code = "timeout";
        throw e;
      }
      this.demoStepSent = false;
      return { ok: true, result: { value: true } };
    }
    if (script === "demonstrate-take") {
      if (!this.demoStepSent) {
        this.demoStepSent = true;
        return { ok: true, result: { value: [{ kind: "click", selector: "#submit" }] } };
      }
      return { ok: true, result: { value: [] } };
    }
    return { ok: true, result: { value: null } };
  }

  handleRpc(method, params) {
    if (method === "tabs.list") return { tabs: [...this.tabs.values()] };
    if (method === "tabs.create") {
      const id = this.forcedNextTabId !== null ? this.forcedNextTabId : this.nextTabId++;
      this.forcedNextTabId = null;
      const url = params.url || "about:blank";
      const t = { id, tab: id, url, title: `${this.profileName}: ${url}`, active: !!params.active, windowId: 1 };
      this.tabs.set(id, t);
      return t;
    }
    if (method === "tabs.close") {
      this.tabs.delete(params.tab ?? params.tabId);
      return { ok: true };
    }
    if (method === "tabs.navigate") {
      const id = params.tab ?? params.tabId;
      const t = this.tabs.get(id);
      if (!t) {
        const e = new Error(`tab ${id} closed`);
        e.code = "closed";
        throw e;
      }
      if (params.url) {
        t.url = params.url;
        t.title = `${this.profileName} Page (${params.url})`;
      }
      return { ok: true, tab: id, url: t.url, title: t.title, status: 200 };
    }
    if (method === "tabs.reload" || method === "tabs.history") {
      const id = params.tab ?? params.tabId;
      const t = this.tabs.get(id);
      return { ok: true, tab: id, url: t ? t.url : "about:blank", status: 200 };
    }
    if (method === "tabs.screenshot") {
      const id = params.tab ?? params.tabId;
      const t = this.tabs.get(id);
      if (!params.allowVisibleCapture) {
        const e = new Error("Visible capture refused: allowVisibleCapture is disabled");
        e.code = "refused";
        throw e;
      }
      if (!t || !t.active) {
        const e = new Error("Tab is not active; pass focusTab or activate it first");
        e.code = "refused";
        throw e;
      }
      return {
        ok: true,
        format: "png",
        mimeType: "image/png",
        base64: PNG_A,
        width: 1,
        height: 1,
        url: this.screenshotUrlOverride !== null ? this.screenshotUrlOverride : t.url,
      };
    }
    if (method === "tabs.captureNetwork") {
      const id = params.tab ?? params.tabId;
      if (params.action === "start") {
        this.netActive.add(id);
        this.netEntries = [
          {
            id: "req-1",
            url: "https://example.com/api/data?token=supersecret99",
            redirectOf: "https://redir.example.com/bounce?api_key=redirectsecret77",
            method: "GET",
            status: 200,
            resourceType: "fetch",
            requestHeaders: [
              ["Authorization", "Bearer tupletoken88"],
              ["X-Custom", "Bearer inlineheader66"],
              ["Accept", "application/json"],
            ],
            headers: {
              "content-type": "application/json",
              authorization: "Bearer realtoken",
              "x-api-key": "k-secret",
              Location: "https://oauth.example.com/callback?code=oauthsecret55&state=st1",
              Referer: "https://app.example.com/login?token=refsecret44",
            },
          },
          {
            id: "req-2",
            url: "https://other.example.com/asset.png",
            method: "POST",
            status: 404,
            resourceType: "image",
            headers: { "content-type": "image/png" },
          },
        ];
        return { ok: true, active: true };
      }
      if (params.action === "status") {
        return { ok: true, active: this.netActive.has(id), count: this.netEntries.length };
      }
      if (params.action === "stop" || params.action === "cancel") {
        this.netActive.delete(id);
        return { ok: true, active: false, entries: this.netEntries };
      }
      return { ok: true };
    }
    if (method === "frame.evalMain") {
      if (params.querySelector) {
        this.lastQuerySelector = params.querySelector;
        return { ok: true, value: 1 };
      }
      const expr = params.expression || "";
      if (expr.includes("document.title")) {
        const id = params.tab ?? params.tabId;
        const t = this.tabs.get(id);
        return { ok: true, value: t ? t.title : `${this.profileName} Title` };
      }
      if (expr.includes("1 + 1") || expr.includes("1+1")) return { ok: true, value: 2 };
      return { ok: true, value: `eval:${this.profileName}:${expr.slice(0, 40)}` };
    }
    if (method === "frame.rpc") {
      const action = params.action || params.op || "";
      if (action === "packaged") return this.handleOverlayScript(params);
      if (action === "snapshotCapture") {
        const id = params.tab ?? params.tabId;
        const t = this.tabs.get(id);
        return {
          ok: true,
          url: t ? t.url : "https://example.com/",
          title: t ? t.title : `${this.profileName} Page`,
          docToken: "doc-1",
          snapshot: `- document "${t ? t.title : this.profileName}"\n  - heading "${this.profileName} Example" [level=1]\n  - textbox "Email" [ref=e1]\n  - button "Submit" [ref=e2]\n  - link "More info" [ref=e3]`,
          refs: {
            e1: { role: "textbox", name: "Email", selector: "input[type=email]" },
            e2: { role: "button", name: "Submit", selector: "button[type=submit]" },
            e3: { role: "link", name: "More info", selector: "a" },
          },
        };
      }
      if (action === "ping") {
        const id = params.tab ?? params.tabId;
        const frameId = params.frameId ?? 0;
        if (typeof this.pingOverride === "function") {
          const custom = this.pingOverride(id, frameId, params);
          if (custom) return custom;
        }
        const t = this.tabs.get(id);
        const href = t ? t.url : "about:blank";
        let origin = "";
        try {
          origin = new URL(href).origin;
        } catch {
          origin = "";
        }
        return { ok: true, docToken: "doc-1", result: { ok: true, href, origin, docToken: "doc-1" } };
      }
      if (action === "upload") this.lastUpload = params;
      if (action === "viewport") return { ok: true, width: 1280, height: 800, scrollX: 0, scrollY: 0 };
      return { ok: true, action, profile: this.profileName };
    }
    return { ok: true, method, profile: this.profileName };
  }
}

function runCli(bin, env, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: safari-browse ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }); });
  });
}

class McpClient {
  constructor(bin, env, extraArgs = []) {
    this.proc = spawn(bin, ["mcp", ...extraArgs], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.stderr = "";
    this.nextId = 1;
    this.pending = new Map();
    this.proc.stdout.on("data", (d) => {
      this.buf += d.toString("utf8");
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
  }
  request(method, params = {}, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout for ${method} (stderr: ${this.stderr})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
  }
}

async function waitForRelay(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/version`);
      if (res.ok) return await res.text();
    } catch {}
    await sleep(100);
  }
  throw new Error(`Relay did not start on port ${port} within ${timeoutMs}ms`);
}

function rawHttp(port, payload, { endAfterWrite = false } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(port, "127.0.0.1");
    let out = "";
    s.on("data", (d) => (out += d.toString("utf8")));
    s.on("end", () => resolve(out));
    s.on("error", reject);
    s.on("connect", () => {
      s.write(payload);
      if (endAfterWrite) s.end();
    });
  });
}

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  PASS  ${name}`);
}

async function testHttpSecurityBoundary(port, token) {
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const jsonAuth = { ...auth, "Content-Type": "application/json" };

  const httpChecks = [
    ["unauth /status", "/status", undefined, 401],
    ["unauth /settings", "/settings", undefined, 401],
    ["bad Origin", "/status", { headers: { ...auth, Origin: "https://evil.example.com" } }, 403],
    ["GET /shutdown", "/shutdown", { headers: auth }, 405],
    ["POST /instructions", "/instructions", { method: "POST", headers: auth }, 405],
    ["POST /profiles", "/profiles", { method: "POST", headers: auth }, 405],
    ["POST /status", "/status", { method: "POST", headers: auth }, 405],
    ["POST /tools", "/tools", { method: "POST", headers: auth }, 405],
    ["Sec-Fetch-Site cross-site", "/status", { headers: { ...auth, "Sec-Fetch-Site": "cross-site" } }, 403],
    ["bad Content-Type /tools/call", "/tools/call", { method: "POST", headers: { ...auth, "Content-Type": "text/plain" }, body: "{}" }, 415],
    ["bad Content-Type /settings", "/settings", { method: "POST", headers: { ...auth, "Content-Type": "text/plain" }, body: "{}" }, 415],
    ["bad POST /settings value", "/settings", { method: "POST", headers: jsonAuth, body: JSON.stringify({ key: "allowVisibleCapture", value: "notabool" }) }, 400],
    ["bad POST /settings unknown key", "/settings", { method: "POST", headers: jsonAuth, body: JSON.stringify({ unknownSetting: true }) }, 400],
    ["bad POST /settings wrong type", "/settings", { method: "POST", headers: jsonAuth, body: JSON.stringify({ allowVisibleCapture: "yes" }) }, 400],
    ["bad POST /settings malformed json", "/settings", { method: "POST", headers: jsonAuth, body: "{bad" }, 400],
    ["valid POST /settings object", "/settings", { method: "POST", headers: jsonAuth, body: JSON.stringify({ idleTabTtlMs: 1800000 }) }, 200],
  ];
  for (const [label, urlPath, init, expected] of httpChecks) {
    const res = await fetch(`${base}${urlPath}`, init);
    assert.equal(res.status, expected, `${label}: expected ${expected}, got ${res.status}`);
  }

  const rawChecks = [
    ["bad Host", `GET /status HTTP/1.1\r\nHost: evil.example.com:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`, "HTTP/1.1 403", {}],
    ["multi-byte UTF-8 Authorization", Buffer.from(`GET /status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: AAAAAAé\r\nConnection: close\r\n\r\n`, "utf8"), "HTTP/1.1 401", {}],
    ["truncated HTTP body", `POST /tools/call HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"name":"status"`, "HTTP/1.1 400", { endAfterWrite: true }],
  ];
  for (const [label, payload, prefix, opts] of rawChecks) {
    const out = await rawHttp(port, payload, opts);
    assert.ok(out.startsWith(prefix), `expected ${prefix} for ${label}, got: ${out}`);
  }

  const stillAlive = await fetch(`${base}/version`);
  assert.equal(stillAlive.status, 200);
  ok("HTTP auth (401 incl. multi-byte UTF-8), Origin/Sec-Fetch-Site (403), 405, 415, truncated body (400), and POST /settings validation");

  // Agent settings tool must refuse mutations while GET /settings returns current state.
  const mutateCases = [
    { key: "allowVisibleCapture", value: "true" },
    { allowVisibleCapture: true },
    { idleTabTtlMs: "0" },
    { action: "SET" },
  ];
  for (let i = 0; i < mutateCases.length; i++) {
    const res = await fetch(`${base}/tools/call`, {
      method: "POST",
      headers: jsonAuth,
      body: JSON.stringify({ name: "settings", arguments: mutateCases[i] }),
    });
    assert.equal(res.status, 400, `settings mutation ${i} should return 400`);
    if (i === 0) {
      const mutateBody = await res.json();
      assert.equal(mutateBody.ok, false);
      assert.ok(mutateBody.text.includes("read-only"), JSON.stringify(mutateBody));
    }
  }
  const getSettings = await fetch(`${base}/settings`, { headers: auth });
  assert.equal(getSettings.status, 200);
  const settingsObj = await getSettings.json();
  assert.equal(settingsObj.allowVisibleCapture, false);
  assert.equal("allowIsolatedEvalFallback" in settingsObj, false);
  ok("Auth boundary: agent settings tool is read-only and refuses unsupported eval-fallback keys");
}

async function testMultiProfileCollision(cli, workProfile, personalProfile) {
  workProfile.forcedNextTabId = 777;
  personalProfile.forcedNextTabId = 777;
  const wNav = await cli("navigate", "https://work.example.com/shared-id", "--browser", "work");
  assert.equal(wNav.code, 0, wNav.stderr);
  assert.equal(JSON.parse(wNav.stdout).tab, 777);
  const pNav = await cli("navigate", "https://personal.example.com/shared-id", "--browser", "personal");
  assert.equal(pNav.code, 0, pNav.stderr);
  assert.equal(JSON.parse(pNav.stdout).tab, 777);

  // Without --browser, tab 777 is ambiguous and MUST fail closed.
  const ambig = await cli("snapshot", "--tab", "777");
  assert.notEqual(ambig.code, 0, `expected ambiguity error, got: ${ambig.stdout}`);
  assert.ok((ambig.stdout + ambig.stderr).includes("multiple profiles"), ambig.stdout + ambig.stderr);

  // With explicit --browser, each resolves its own profile.
  const wSnap = await cli("snapshot", "--tab", "777", "--browser", "work");
  assert.equal(wSnap.code, 0, wSnap.stderr);
  assert.ok(wSnap.stdout.includes("Work Example"), wSnap.stdout);
  const pSnap = await cli("snapshot", "--tab", "777", "--browser", "personal");
  assert.equal(pSnap.code, 0, pSnap.stderr);
  assert.ok(pSnap.stdout.includes("Personal Example"), pSnap.stdout);

  assert.equal((await cli("tabs", "close", "--tab", "777", "--browser", "work")).code, 0);
  assert.equal((await cli("tabs", "close", "--tab", "777", "--browser", "personal")).code, 0);
  ok("Multi-profile (profile_id, tab_id) keying isolates colliding tab IDs and fails closed on ambiguity");
}

async function testOverlayFlows(work, workProfile, workTab) {
  workProfile.overlayCalls = [];
  const handoffRes = await work(
    "handoff", "--json",
    JSON.stringify({ tab: Number(workTab), message: "Sign in", timeoutMs: 5000 }),
  );
  assert.equal(handoffRes.code, 0, handoffRes.stderr || handoffRes.stdout);
  const hObj = JSON.parse(handoffRes.stdout);
  assert.equal(hObj.outcome, "continue", handoffRes.stdout);
  const hInstall = workProfile.overlayCalls.find((c) => c.script === "handoff-install");
  assert.ok(hInstall && hInstall.args[2] > Date.now() - 5000, `expected epoch ms deadline: ${JSON.stringify(hInstall)}`);
  const hWait = workProfile.overlayCalls.find((c) => c.script === "handoff-wait");
  assert.ok(hWait && hWait.awaitPromise === true && hWait.args[1] <= 2000, `expected awaitPromise+relative ms: ${JSON.stringify(hWait)}`);
  assert.ok(workProfile.overlayCalls.some((c) => c.script === "handoff-remove"));

  workProfile.overlayCalls = [];
  workProfile.overlayResult = "timeout";
  const hTimeoutRes = await work(
    "handoff", "--json",
    JSON.stringify({ tab: Number(workTab), message: "Wait", timeoutMs: 10000 }),
  );
  assert.equal(hTimeoutRes.code, 0, hTimeoutRes.stderr || hTimeoutRes.stdout);
  assert.equal(JSON.parse(hTimeoutRes.stdout).outcome, "timeout", hTimeoutRes.stdout);
  assert.equal(workProfile.overlayCalls.filter((c) => c.script === "handoff-wait").length, 1, "handoff timeout must resolve in 1 poll without spinning");
  workProfile.overlayResult = "continue";

  workProfile.overlayCalls = [];
  workProfile.overlayResult = "unexpected";
  const hUnexpRes = await work(
    "handoff", "--json",
    JSON.stringify({ tab: Number(workTab), message: "Bad", timeoutMs: 10000 }),
  );
  assert.notEqual(hUnexpRes.code, 0, `expected unexpected handoff-wait error, got ${hUnexpRes.stdout}`);
  const unexpPolls = workProfile.overlayCalls.filter((c) => c.script === "handoff-wait").length;
  assert.ok(unexpPolls >= 1 && unexpPolls <= 5, `expected bounded polls without spin, got ${unexpPolls}`);
  workProfile.overlayResult = "continue";

  workProfile.overlayCalls = [];
  const demoRes = await work(
    "demonstrate", "--json",
    JSON.stringify({ tab: Number(workTab), message: "Show steps", timeoutMs: 5000 }),
  );
  assert.equal(demoRes.code, 0, demoRes.stderr || demoRes.stdout);
  const dObj = JSON.parse(demoRes.stdout);
  assert.equal(dObj.outcome, "continue", demoRes.stdout);
  assert.ok(Array.isArray(dObj.steps) && dObj.steps.length >= 1, demoRes.stdout);
  assert.ok(workProfile.overlayCalls.some((c) => c.script === "handoff-install"));
  assert.ok(workProfile.overlayCalls.some((c) => c.script === "demonstrate-install"));
  assert.ok(workProfile.overlayCalls.some((c) => c.script === "demonstrate-take" && c.awaitPromise === true));
  assert.ok(workProfile.overlayCalls.some((c) => c.script === "demonstrate-remove"));
  assert.ok(workProfile.overlayCalls.some((c) => c.script === "handoff-remove"));
  // Partial demonstrate reinstall recovery (1 transient failure -> retry succeeds & records step).
  workProfile.overlayCalls = [];
  workProfile.handoffReturnNullOnce = true;
  workProfile.demoInstallSkipCount = 1;
  workProfile.demoInstallFailRemaining = 1;
  const demoRecoverRes = await work(
    "demonstrate", "--json",
    JSON.stringify({ tab: Number(workTab), message: "Recover demo", timeoutMs: 10000 }),
  );
  assert.equal(demoRecoverRes.code, 0, demoRecoverRes.stderr || demoRecoverRes.stdout);
  const drObj = JSON.parse(demoRecoverRes.stdout);
  assert.equal(drObj.outcome, "continue", demoRecoverRes.stdout);
  assert.ok(Array.isArray(drObj.steps) && drObj.steps.length >= 1, demoRecoverRes.stdout);
  assert.equal(workProfile.overlayCalls.filter((c) => c.script === "demonstrate-install").length, 3, "expected initial + failed reinstall + recovered reinstall");

  // Persistent partial demonstrate reinstall failures hit MAX_OVERLAY_REINSTALL_FAILURES (3) and fail cleanly.
  workProfile.overlayCalls = [];
  workProfile.handoffReturnNullOnce = true;
  workProfile.demoInstallSkipCount = 1;
  workProfile.demoInstallFailRemaining = 10;
  const demoFailRes = await work(
    "demonstrate", "--json",
    JSON.stringify({ tab: Number(workTab), message: "Fail demo", timeoutMs: 10000 }),
  );
  assert.notEqual(demoFailRes.code, 0, `expected demonstrate to fail after 3 reinstall errors, got ${demoFailRes.stdout}`);
  assert.equal(workProfile.overlayCalls.filter((c) => c.script === "demonstrate-install").length, 4, "expected initial + 3 failed reinstalls");
  workProfile.demoInstallSkipCount = 0;
  workProfile.demoInstallFailRemaining = 0;
  workProfile.handoffReturnNullOnce = false;
  ok("Overlay flows (handoff, timeout, unexpected guard, demonstrate dual install & partial reinstall recovery/cap)");
}

async function testMcpStdio(bin, env, activeTab, work) {
  const opencode = new McpClient(bin, env);
  try {
    const init = await opencode.request("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "opencode", version: "1.0.0" },
    });
    assert.ok(init.result);
    assert.equal(init.result.capabilities?.tools?.listChanged, false, JSON.stringify(init.result));
    opencode.notify("notifications/initialized");
    const list = await opencode.request("tools/list");
    const names = (list.result?.tools || []).map((t) => t.name);
    assert.ok(names.includes("navigate") && names.includes("snapshot") && names.includes("click"));
    assert.ok(!names.includes("execute"), `unexpected 'execute' tool in MCP list: ${names}`);
    assert.equal(names.length, 22, `expected 22 supported MCP tools, got ${names.length}: ${names}`);
    for (const unsupported of ["dialog", "emulate", "console", "recording"]) {
      assert.ok(!names.includes(unsupported), `MCP tools/list should omit unsupported tool '${unsupported}'`);
    }
    ok("MCP stdio OpenCode receives 22 supported plain typed tools (omits unsupported)");

    const ping = await opencode.request("ping");
    assert.deepEqual(ping.result, {});
    ok("MCP stdio ping succeeds");

    const parseErr = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for -32700 parse error")), 5000);
      const onData = (d) => {
        const text = d.toString("utf8");
        if (text.includes("-32700")) {
          clearTimeout(timer);
          opencode.proc.stdout.off("data", onData);
          resolve(text);
        }
      };
      opencode.proc.stdout.on("data", onData);
      opencode.proc.stdin.write("{not valid json\n");
    });
    assert.ok(parseErr.includes("-32700"));
    const utf8Err = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for -32700 invalid utf8 error")), 5000);
      const onData = (d) => {
        const text = d.toString("utf8");
        if (text.includes("-32700")) {
          clearTimeout(timer);
          opencode.proc.stdout.off("data", onData);
          resolve(text);
        }
      };
      opencode.proc.stdout.on("data", onData);
      opencode.proc.stdin.write(Buffer.from([0xff, 0xfe, 0x0a]));
    });
    assert.ok(utf8Err.includes("-32700"));
    ok("MCP stdio returns -32700 on malformed JSON and invalid UTF-8");

    const badArgs = await opencode.request("tools/call", { name: "status", arguments: ["not", "an", "object"] });
    assert.equal(badArgs.error?.code, -32602, JSON.stringify(badArgs));
    ok("MCP stdio returns -32602 on non-object arguments");

    const callStatus = await opencode.request("tools/call", { name: "status", arguments: {} });
    assert.ok(callStatus.result && !callStatus.result.isError);
    ok("MCP stdio tools/call status succeeds");

    const callShot = await opencode.request("tools/call", { name: "screenshot", arguments: { tab: Number(activeTab), browser: "work" } });
    assert.ok(callShot.result && !callShot.result.isError, JSON.stringify(callShot));
    const imgBlock = (callShot.result.content || []).find((c) => c.type === "image");
    assert.ok(imgBlock && imgBlock.mimeType === "image/png" && imgBlock.data === PNG_A, JSON.stringify(callShot));
    const callShotLabels = await opencode.request("tools/call", { name: "screenshot", arguments: { tab: Number(activeTab), browser: "work", labels: true } });
    assert.ok(callShotLabels.result && !callShotLabels.result.isError, JSON.stringify(callShotLabels));
    const lblImg = (callShotLabels.result.content || []).find((c) => c.type === "image");
    const lblText = (callShotLabels.result.content || []).find((c) => c.type === "text");
    assert.ok(lblImg && lblImg.mimeType === "image/png" && lblImg.data === PNG_A, JSON.stringify(callShotLabels));
    assert.ok(lblText && lblText.text.includes("Submit"), JSON.stringify(callShotLabels));
    work.labelsValue = [];
    const callShotEmptyLabels = await opencode.request("tools/call", { name: "screenshot", arguments: { tab: Number(activeTab), browser: "work", labels: true } });
    assert.ok(callShotEmptyLabels.result && !callShotEmptyLabels.result.isError, JSON.stringify(callShotEmptyLabels));
    assert.equal((callShotEmptyLabels.result.content || []).length, 1, `expected only image block when labels=[], got ${JSON.stringify(callShotEmptyLabels)}`);
    assert.equal(callShotEmptyLabels.result.content[0].type, "image");
    work.labelsValue = [{ label: 1, role: "button", text: "Submit", selector: "button[type=submit]", rect: [0, 0, 10, 10] }];
    ok("MCP stdio tools/call screenshot returns image (+ non-empty labels text) content blocks");

    const callUnsupported = await opencode.request("tools/call", { name: "dialog", arguments: { action: "accept" } });
    assert.equal(callUnsupported.result?.isError, true, `expected isError:true for unsupported dialog tool, got ${JSON.stringify(callUnsupported)}`);
    const unsupText = (callUnsupported.result?.content || []).map((c) => c.text || "").join(" ").toLowerCase();
    assert.ok(unsupText.includes("unsupported"), `expected unsupported error message, got ${JSON.stringify(callUnsupported)}`);
    ok("MCP stdio tools/call on unsupported tool 'dialog' returns honest unsupported error (isError: true)");

    const callBad = await opencode.request("tools/call", { name: "no_such_tool", arguments: {} });
    assert.ok(callBad.error || callBad.result?.isError);
    ok("MCP stdio tools/call unknown tool returns error");
  } finally {
    opencode.close();
  }

  const claude = new McpClient(bin, env);
  try {
    const init = await claude.request("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code", version: "2.0.0" },
    });
    assert.ok(init.result);
    claude.notify("notifications/initialized");
    const list = await claude.request("tools/list");
    const names = (list.result?.tools || []).map((t) => t.name);
    assert.ok(names.includes("navigate") && names.includes("snapshot") && names.includes("click"));
    assert.ok(!names.includes("execute"), `unexpected 'execute' tool in MCP list: ${names}`);
    assert.equal(names.length, 22, `expected 22 supported MCP tools, got ${names.length}: ${names}`);
    for (const unsupported of ["dialog", "emulate", "console", "recording"]) {
      assert.ok(!names.includes(unsupported), `MCP tools/list should omit unsupported tool '${unsupported}'`);
    }
    ok("MCP stdio Claude Code also receives 22 supported plain typed tools (omits unsupported)");
  } finally {
    claude.close();
  }
}

async function main() {
  const bin = findBinary();
  const tmpDir = fs.mkdtempSync(path.join("/tmp", "sb-e2e-"));
  const socketPath = path.join(tmpDir, "r.sock");
  assert.ok(Buffer.byteLength(socketPath) < 104, `socket path too long: ${socketPath}`);
  const port = await pickFreePort();
  const fileRoot = path.join(tmpDir, "files");
  fs.mkdirSync(fileRoot, { recursive: true });
  const uploadPath = path.join(fileRoot, "sample.txt");
  fs.writeFileSync(uploadPath, "hello upload");

  const tokenFile = path.join(tmpDir, "relay.token");
  const env = {
    ...process.env,
    SAFARI_BROWSE_SOCKET: socketPath,
    SAFARI_BROWSE_PORT: String(port),
    SAFARI_BROWSE_TOKEN_FILE: tokenFile,
    SAFARI_BROWSE_FILES_DIR: fileRoot,
  };

  console.log(`E2E: bin=${bin}, port=${port}, socket=${socketPath}`);
  const relay = spawn(bin, ["serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let relayErr = "";
  relay.stderr.on("data", (d) => (relayErr += d.toString("utf8")));

  const workProfile = new MockSafariProfile(socketPath, "work-1", "Work");
  const personalProfile = new MockSafariProfile(socketPath, "personal-1", "Personal");
  const cli = (...a) => runCli(bin, env, a);
  const work = (...a) => cli(...a, "--browser", "work");

  try {
    await waitForRelay(port);
    ok("relay serve starts and responds on /version");

    const token = fs.readFileSync(tokenFile, "utf8").trim();
    assert.ok(/^[0-9a-f]{64}$/.test(token));
    await testHttpSecurityBoundary(port, token);

    await workProfile.connect();
    await personalProfile.connect();
    ok("two mock Safari profiles connect via Unix socket hello/hello_ok");

    assert.equal((await cli("version")).code, 0);
    ok("CLI version");
    const toolsRes = await cli("tools");
    assert.ok(
      toolsRes.code === 0
      && toolsRes.stdout.includes("navigate")
      && toolsRes.stdout.includes("dialog (unsupported)")
      && !toolsRes.stdout.includes("\nexecute"),
    );
    ok("CLI tools");
    const statusJson = JSON.parse((await cli("status", "--json")).stdout);
    assert.ok(statusJson && statusJson.connectedProfiles === 2);
    ok("CLI status --json");
    const profRes = await cli("profiles");
    assert.ok(profRes.stdout.includes("Work") && profRes.stdout.includes("Personal"));
    ok("CLI profiles lists both profiles");

    const navWork = await work("navigate", "https://work.example.com/app");
    const workTab = String(JSON.parse(navWork.stdout).tab);
    const navPersonal = await cli("navigate", "https://personal.example.com/news", "--browser", "personal");
    const personalTab = String(JSON.parse(navPersonal.stdout).tab);
    ok("CLI navigate routes to Work and Personal profiles");

    const pSnapNoBrowser = await cli("snapshot", "--tab", personalTab);
    assert.ok(pSnapNoBrowser.code === 0 && pSnapNoBrowser.stdout.includes("Personal Example"));
    ok("--tab routes uniquely to owning profile without --browser");

    await testMultiProfileCollision(cli, workProfile, personalProfile);

    const showOne = await work("show", workTab);
    assert.ok(showOne.code === 0 && showOne.stdout.includes(workTab));
    assert.equal((await work("click", "--selector", "[data-testid=submit]", "--tab", workTab)).code, 0);
    ok("show <tab> and [data-testid=submit] selector quoting");

    // allowedOrigins prefix bypass, restricted scheme, AND live redirect refusal.
    const restrictedNav = await work(
      "navigate", "--json",
      JSON.stringify({ url: "https://work.example.com/scoped", allowedOrigins: ["https://work.example.com"] }),
    );
    const scopedTab = String(JSON.parse(restrictedNav.stdout).tab);
    assert.notEqual((await work("navigate", "--json", JSON.stringify({ tab: Number(scopedTab), url: "https://work.example.com.evil.com/" }))).code, 0);
    assert.notEqual((await work("navigate", "--json", JSON.stringify({ tab: Number(scopedTab), url: "javascript:alert(1)" }))).code, 0);
    // Subframe nav.completed (frameId: 1, "1", null, duplicate frameId) with disallowed origin must NOT wedge allowedOrigins tab.
    await workProfile.emitEvent("nav.completed", { tabId: Number(scopedTab), frameId: 1, url: "https://ads.evil.example/frame", title: "Ad" });
    await workProfile.emitEvent("nav.completed", { tabId: Number(scopedTab), frameId: "1", url: "https://ads.evil.example/frame-str", title: "Ad2" });
    await workProfile.emitEvent("nav.completed", { tabId: Number(scopedTab), frameId: null, url: "https://ads.evil.example/frame-null", title: "Ad3" });
    await new Promise((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      sock.on("error", reject);
      sock.on("connect", () => {
        sock.write(`{"type":"event","profileId":"work-1","seq":${workProfile.nextEventSeq++},"event":"nav.completed","params":{"tabId":${Number(scopedTab)},"frameId":0,"frameId":1,"url":"https://ads.evil.example/dup","title":"Dup"}}\n`);
      });
      sock.on("data", () => { sock.end(); resolve(); });
    });
    const afterSubframeSnap = await work("snapshot", "--tab", scopedTab);
    assert.equal(afterSubframeSnap.code, 0, `subframe event should not wedge tab: ${afterSubframeSnap.stdout + afterSubframeSnap.stderr}`);
    const badFrameSnap = await work("snapshot", "--json", JSON.stringify({ tab: Number(scopedTab), frame: "1" }));
    assert.notEqual(badFrameSnap.code, 0, `expected invalid string frame refusal, got: ${badFrameSnap.stdout}`);
    assert.ok((badFrameSnap.stdout + badFrameSnap.stderr).includes("non-negative integer"), badFrameSnap.stdout + badFrameSnap.stderr);

    // Simulate out-of-band redirect to disallowed origin in Safari.
    const scopedObj = workProfile.tabs.get(Number(scopedTab));
    const origUrl = scopedObj.url;
    scopedObj.url = "https://attacker.example.com/phish";
    const redirSnap = await work("snapshot", "--tab", scopedTab);
    assert.notEqual(redirSnap.code, 0, `expected live origin refusal after redirect, got: ${redirSnap.stdout}`);
    scopedObj.url = origUrl;

    // Critical #1: tabs.new blank tab with allowedOrigins works; about:blank subframe with opaque/disallowed origin is refused; allowed inherited origin succeeds.
    const blankScopedRes = await work(
      "tabs", "--json",
      JSON.stringify({ action: "new", allowedOrigins: ["https://work.example.com"] }),
    );
    assert.equal(blankScopedRes.code, 0, blankScopedRes.stderr || blankScopedRes.stdout);
    const blankScopedTab = String(JSON.parse(blankScopedRes.stdout).tab);
    assert.equal((await work("navigate", "--json", JSON.stringify({ tab: Number(blankScopedTab), url: "https://work.example.com/after-blank" }))).code, 0);
    assert.equal((await work("tabs", "close", "--tab", blankScopedTab)).code, 0);

    workProfile.pingOverride = (_id, frameId) => {
      if (frameId === 1) return { ok: true, docToken: "doc-sub", result: { ok: true, href: "about:blank", origin: "null", docToken: "doc-sub" } };
      return null;
    };
    assert.notEqual((await work("snapshot", "--json", JSON.stringify({ tab: Number(scopedTab), frame: 1 }))).code, 0);

    workProfile.pingOverride = (_id, frameId) => {
      if (frameId === 1) return { ok: true, docToken: "doc-sub", result: { ok: true, href: "about:blank", origin: "https://evil.example.com", docToken: "doc-sub" } };
      return null;
    };
    assert.notEqual((await work("snapshot", "--json", JSON.stringify({ tab: Number(scopedTab), frame: 1 }))).code, 0);

    workProfile.pingOverride = (_id, frameId) => {
      if (frameId === 1) return { ok: true, docToken: "doc-sub", result: { ok: true, href: "about:blank", origin: "https://work.example.com", docToken: "doc-sub" } };
      return null;
    };
    assert.equal((await work("snapshot", "--json", JSON.stringify({ tab: Number(scopedTab), frame: 1 }))).code, 0);
    workProfile.pingOverride = null;

    // Critical #1: empty allowedOrigins still performs live ping/scheme check (catches redirect to file:).
    const workObj = workProfile.tabs.get(Number(workTab));
    const savedWorkUrl = workObj.url;
    workObj.url = "file:///etc/passwd";
    assert.notEqual((await work("snapshot", "--tab", workTab)).code, 0);
    workObj.url = savedWorkUrl;
    ok("allowedOrigins blocks prefix bypass, javascript:, about:blank opaque/disallowed subframes, empty-allowlist file: redirects, and live redirects");

    assert.ok((await work("snapshot", "--tab", workTab)).stdout.includes("Work Example"));
    assert.equal((await work("click", "--ref", "e2", "--tab", workTab)).code, 0);
    const clickRpc = [...workProfile.rpcLog].reverse().find((r) => r.method === "frame.rpc" && r.params?.action === "click");
    assert.equal(clickRpc?.params?.expectedDocToken, "doc-1", `expected expectedDocToken on frame.rpc click: ${JSON.stringify(clickRpc)}`);
    assert.equal(clickRpc?.params?.args?.expectedDocToken, "doc-1", `expected expectedDocToken in frame.rpc args: ${JSON.stringify(clickRpc)}`);
    assert.equal((await work("fill", "--ref", "e1", "--value", "a@b.com", "--tab", workTab)).code, 0);
    assert.equal((await work("fill", "--ref", "e1", "--value", "01234", "--tab", workTab)).code, 0);
    const fillRpc = [...workProfile.rpcLog].reverse().find((r) => r.method === "frame.rpc" && r.params?.action === "fill");
    assert.equal(fillRpc?.params?.args?.value, "01234", `expected leading-zero string '01234', got ${JSON.stringify(fillRpc)}`);
    assert.equal((await work("type", "--text", "12345", "--tab", workTab)).code, 0);
    assert.ok((await work("eval", "1 + 1", "--tab", workTab)).stdout.includes("2"));
    const evalRpc = [...workProfile.rpcLog].reverse().find((r) => r.method === "frame.evalMain");
    assert.equal(evalRpc?.params?.expectedDocToken, "doc-1", `expected expectedDocToken on frame.evalMain: ${JSON.stringify(evalRpc)}`);

    // High #4: webmcp hardening (strict action, required name, static arrow fn + arg, no raw caller eval fields)
    assert.notEqual((await work("webmcp", "--json", JSON.stringify({ tab: Number(workTab), action: "exec" }))).code, 0);
    assert.notEqual((await work("webmcp", "--json", JSON.stringify({ tab: Number(workTab), action: "call", name: "" }))).code, 0);
    const wmcpCall = await work("webmcp", "--json", JSON.stringify({
      tab: Number(workTab),
      action: "call",
      name: "search",
      input: { q: "safari'\"\\test" },
      ref: "e1",
      selector: "#evil",
      awaitPromise: false,
    }));
    assert.equal(wmcpCall.code, 0, wmcpCall.stderr || wmcpCall.stdout);
    const wmcpRpc = [...workProfile.rpcLog].reverse().find((r) => r.method === "frame.evalMain");
    assert.equal(wmcpRpc?.params?.expectedDocToken, "doc-1", JSON.stringify(wmcpRpc));
    assert.equal(wmcpRpc?.params?.awaitPromise, true, JSON.stringify(wmcpRpc));
    assert.equal(wmcpRpc?.params?.ref, undefined, JSON.stringify(wmcpRpc));
    assert.equal(wmcpRpc?.params?.selector, undefined, JSON.stringify(wmcpRpc));
    assert.deepEqual(wmcpRpc?.params?.arg, { name: "search", input: { q: "safari'\"\\test" } }, JSON.stringify(wmcpRpc));
    assert.ok(!String(wmcpRpc?.params?.expression || "").includes("safari'"), `webmcp must not interpolate input into JS: ${JSON.stringify(wmcpRpc)}`);
    const navBadNumericId = await cli("navigate", "--json", JSON.stringify({ id: 999, url: "https://work.example.com/nope" }));
    assert.notEqual(navBadNumericId.code, 0, `expected numeric id 999 to fail instead of spawning new tab: ${navBadNumericId.stdout}`);
    assert.ok((navBadNumericId.stdout + navBadNumericId.stderr).includes("not owned"), navBadNumericId.stdout + navBadNumericId.stderr);
    ok("CLI snapshot / click / fill (incl. 01234) / type / eval / webmcp / expectedDocToken / navigate numeric id refusal");

    // Upload sandbox + single-string files + dangling symlink.
    const uploadRes = await work("upload", "--json", JSON.stringify({ tab: Number(workTab), selector: "input[type=file]", files: [uploadPath] }));
    assert.equal(uploadRes.code, 0, uploadRes.stderr);
    assert.equal(workProfile.lastUpload.args.files[0].base64, "aGVsbG8gdXBsb2Fk");
    workProfile.lastUpload = null;
    const uploadStrRes = await work("upload", "--json", JSON.stringify({ tab: Number(workTab), selector: "input[type=file]", files: uploadPath }));
    assert.equal(uploadStrRes.code, 0, uploadStrRes.stderr);
    assert.equal(workProfile.lastUpload.args.files[0].base64, "aGVsbG8gdXBsb2Fk");
    assert.notEqual((await work("upload", "--json", JSON.stringify({ tab: Number(workTab), selector: "input[type=file]", files: ["/etc/hosts"] }))).code, 0);
    const danglingLink = path.join(fileRoot, "dangling.txt");
    fs.symlinkSync(path.join(tmpDir, "nonexistent-outside.txt"), danglingLink);
    assert.notEqual((await work("upload", "--json", JSON.stringify({ tab: Number(workTab), selector: "input[type=file]", files: [danglingLink] }))).code, 0);
    ok("CLI upload resolves array & single-string sandboxed path and refuses escapes/symlinks");

    // Screenshot opt-in boundary via CLI `set` -> POST /settings.
    assert.notEqual((await work("screenshot", "--tab", workTab)).code, 0);
    assert.notEqual((await work("screenshot", "--json", JSON.stringify({ tab: Number(workTab), allowVisibleCapture: true }))).code, 0);
    const setCap = await cli("set", "allowVisibleCapture", "true");
    assert.equal(setCap.code, 0, setCap.stderr);
    assert.notEqual((await work("screenshot", "--tab", workTab)).code, 0);
    assert.notEqual((await work("screenshot", "--tab", "101")).code, 0);
    const activeNav = await work("navigate", "--json", JSON.stringify({ url: "https://work.example.com/active", keepVisible: true, allowedOrigins: ["https://work.example.com"] }));
    const activeTab = String(JSON.parse(activeNav.stdout).tab);
    const shotOutPath = path.join(tmpDir, "shot.png");
    assert.equal((await work("screenshot", "--tab", activeTab, "--output", shotOutPath)).code, 0);
    assert.deepEqual([...fs.readFileSync(shotOutPath).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    // Medium #16: post-capture screenshot URL outside allowedOrigins is discarded
    workProfile.screenshotUrlOverride = "https://attacker.example.com/navigated-mid-shot";
    assert.notEqual((await work("screenshot", "--tab", activeTab)).code, 0);
    workProfile.screenshotUrlOverride = null;
    // Restore registry URL via navigate back to allowed origin
    assert.equal((await work("navigate", "--json", JSON.stringify({ tab: Number(activeTab), url: "https://work.example.com/active" }))).code, 0);
    ok("CLI set -> POST /settings enables active-tab screenshot PNG output and enforces post-capture origin check");

    const diffSame = await cli("screenshot_diff", "--json", JSON.stringify({ beforeBase64: PNG_A, afterBase64: PNG_A }));
    const diffChg = await cli("screenshot_diff", "--json", JSON.stringify({ beforeBase64: PNG_A, afterBase64: PNG_B }));
    assert.ok(diffSame.stdout.includes("\"identical\":true") && diffChg.stdout.includes("\"identical\":false"));
    // Critical #2: negative lengthDelta when afterBase64 decodes to fewer bytes than beforeBase64
    const diffNeg = await cli("screenshot_diff", "--json", JSON.stringify({ beforeBase64: "YWJjZGVm", afterBase64: "YWJj" }));
    assert.equal(diffNeg.code, 0, diffNeg.stderr || diffNeg.stdout);
    const diffNegObj = JSON.parse(diffNeg.stdout);
    assert.equal(diffNegObj.lengthDelta, -3, diffNeg.stdout);
    assert.ok(diffNegObj.lengthDelta < 0);
    ok("CLI screenshot_diff detects identical, changed, and negative lengthDelta payloads");

    // readOnly blocks click, hover, scroll, and webmcp call (but allows webmcp list).
    const roNav = await work("navigate", "--json", JSON.stringify({ url: "https://work.example.com/ro", readOnly: true }));
    const roTab = String(JSON.parse(roNav.stdout).tab);
    assert.notEqual((await work("click", "--tab", roTab, "--selector", "button")).code, 0);
    assert.notEqual((await work("hover", "--tab", roTab, "--selector", "button")).code, 0);
    assert.notEqual((await work("scroll", "--tab", roTab, "--selector", "body")).code, 0);
    assert.equal((await work("webmcp", "--json", JSON.stringify({ tab: Number(roTab), action: "list" }))).code, 0);
    assert.notEqual((await work("webmcp", "--json", JSON.stringify({ tab: Number(roTab), action: "call", name: "doThing" }))).code, 0);
    ok("readOnly tab refuses click, hover, scroll, and webmcp call (allows webmcp list)");

    // Network tuple, redirectOf, Location, and Referer redaction + filter-after-redact.
    assert.equal((await work("network", "start", "--tab", workTab)).code, 0);
    const netStop = await work("network", "--json", JSON.stringify({ action: "stop", tab: Number(workTab), method: "GET", statusMin: 200, statusMax: 299 }));
    assert.equal(netStop.code, 0, netStop.stderr);
    for (const secret of ["supersecret99", "redirectsecret77", "tupletoken88", "inlineheader66", "realtoken", "k-secret", "oauthsecret55", "refsecret44", "other.example.com"]) {
      assert.ok(!netStop.stdout.includes(secret), `leaked '${secret}' in ${netStop.stdout}`);
    }
    assert.ok(netStop.stdout.includes("oauth.example.com/callback"), netStop.stdout);
    ok("CLI network start/stop redacts URL, redirectOf, Location/Referer, [name,value] tuples, headers, and applies filters");

    const tabsObj = JSON.parse((await work("tabs", "list")).stdout);
    assert.ok(Array.isArray(tabsObj.tabs) && tabsObj.tabs.some((t) => String(t.tab) === workTab && t.owned === true));
    assert.equal((await cli("settings")).code, 0);
    ok("CLI tabs list and read-only settings");

    await testOverlayFlows(work, workProfile, workTab);

    assert.equal((await work("tabs", "close", "--tab", roTab)).code, 0);
    assert.notEqual((await work("tabs", "close", "--tab", "101")).code, 0);
    ok("CLI tabs close allows agent-opened readOnly tab and refuses unowned tab");

    await testMcpStdio(bin, env, activeTab, workProfile);

    // Clean authenticated POST shutdown & token file cleanup.
    const shutRes = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    assert.ok(shutRes.ok);
    await sleep(200);
    assert.equal(fs.existsSync(tokenFile), false, "expected relay.token to be unlinked on clean shutdown");
    ok("HTTP POST /shutdown cleanly stops relay and unlinks relay.token");

    console.log(`\nALL ${passed} E2E CHECKS PASSED`);
  } catch (err) {
    console.error("E2E FAILED:", err);
    if (relayErr) console.error("RELAY STDERR:\n" + relayErr);
    process.exitCode = 1;
  } finally {
    workProfile.stop();
    personalProfile.stop();
    relay.kill("SIGTERM");
    await sleep(200);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main();
