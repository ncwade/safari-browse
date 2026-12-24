import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createBackgroundController, detectCapabilities, setTabAuthorization } from "../../safari-ext/src/background/controller.mjs";
import { createNativeRelayClient } from "../../safari-ext/src/background/native-client.mjs";
import { createNetworkManager, isSensitiveHeader, redactUrl } from "../../safari-ext/src/background/network.mjs";
import { checkSiteAccess, formatPermissionError, isSafariPermissionError } from "../../safari-ext/src/background/permissions.mjs";
import { createProfileManager, profileKey } from "../../safari-ext/src/background/profiles.mjs";
import { HELPERS_VERSION, KEEPALIVE_ALARM_NAME, NATIVE_APP_ID } from "../../safari-ext/src/shared/protocol.mjs";

function makeMemoryStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    async get(key) {
      if (typeof key === "string") {
        return key in store ? { [key]: store[key] } : {};
      }
      return { ...store };
    },
    async set(obj) {
      Object.assign(store, obj);
    },
  };
}

function makeEventTarget() {
  const listeners = new Set();
  return {
    listeners,
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

function makeMockBrowser(overrides = {}) {
  const tabs = new Map();
  let nextTabId = 10;
  const mock = {
    runtime: {
      id: "safari-browse-test",
      sendNativeMessage: async () => ({ type: "noop" }),
    },
    alarms: {
      created: [],
      onAlarm: makeEventTarget(),
      create(name, info) {
        this.created.push({ name, info });
      },
    },
    tabs: {
      onCreated: makeEventTarget(),
      onRemoved: makeEventTarget(),
      async get(id) {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return { ...tabs.get(id) };
      },
      async query(filter = {}) {
        return [...tabs.values()].filter((t) => {
          if (filter.active !== undefined && Boolean(t.active) !== filter.active) return false;
          return true;
        });
      },
      async create(opts = {}) {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: opts.windowId ?? 1,
          url: opts.url || "about:blank",
          title: "",
          active: Boolean(opts.active),
        };
        tabs.set(id, tab);
        return { ...tab };
      },
      async update(id, patch = {}) {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        if (patch.active === true) {
          for (const other of tabs.values()) {
            if (other.windowId === tab.windowId) other.active = false;
          }
        }
        Object.assign(tab, patch);
        return { ...tab };
      },
      async remove(id) {
        tabs.delete(id);
      },
      async reload() {},
      async sendMessage() {
        return { ok: true, docToken: "doc-1", result: { ok: true } };
      },
      async executeScript() {
        return [];
      },
      async captureVisibleTab() {
        return "data:image/png;base64,iVBORw0KGgo=";
      },
    },
    windows: {
      async update() {},
      async create(opts = {}) {
        const tab = await mock.tabs.create({ url: opts.url, active: Boolean(opts.focused), windowId: 2 });
        return { id: 2, tabs: [tab] };
      },
    },
    webNavigation: {
      onCommitted: makeEventTarget(),
      onDOMContentLoaded: makeEventTarget(),
      onCompleted: makeEventTarget(),
      onReferenceFragmentUpdated: makeEventTarget(),
      onHistoryStateUpdated: makeEventTarget(),
      async getFrame() {
        return { documentId: "doc-uuid-1" };
      },
    },
    webRequest: {
      onBeforeRequest: makeEventTarget(),
      onSendHeaders: makeEventTarget(),
      onBeforeRedirect: makeEventTarget(),
      onResponseStarted: makeEventTarget(),
      onCompleted: makeEventTarget(),
      onErrorOccurred: makeEventTarget(),
    },
    scripting: {
      async executeScript() {
        return [{ result: { ok: true, value: 42 } }];
      },
    },
    _tabs: tabs,
    ...overrides,
  };
  return mock;
}

function setupController(tabEntries = [], opts = {}) {
  const browser = makeMockBrowser(opts.browserOverrides || {});
  for (const t of tabEntries) browser._tabs.set(t.id, { ...t });
  const events = [];
  const net = createNetworkManager({ browser });
  net.attachListeners((event, params) => events.push({ event, params }));
  for (const t of opts.grantTabs || []) {
    if (typeof t === "number") net.grantTab(t, "created");
    else net.grantTab(t.id, t.source || "created");
  }
  const ctrl = createBackgroundController(net, {
    browser,
    ...(opts.getSettings ? { getSettings: opts.getSettings } : {}),
  });
  return { browser, net, ctrl, events };
}

function scheduleNav(browser, id, { url, title, status = "complete", events = ["onCompleted"], delayMs = 10, before = [] } = {}) {
  for (const [ev, payload] of before) {
    if (ev === "onUpdated") browser.tabs.onUpdated.emit(id, payload.changeInfo, payload.tab);
    else browser.webNavigation[ev].emit({ tabId: id, frameId: 0, ...payload });
  }
  setTimeout(() => {
    if (url !== undefined) {
      browser._tabs.set(id, { ...browser._tabs.get(id), url, ...(title !== undefined ? { title } : {}), status });
    }
    for (const ev of events) {
      if (ev === "onUpdated") {
        browser.tabs.onUpdated.emit(id, { status, url }, { id, url, status });
      } else {
        browser.webNavigation[ev].emit({ tabId: id, frameId: 0, url });
      }
    }
  }, delayMs);
}

describe("multi-profile storage isolation", () => {
  it("namespaces keys and creates distinct profiles across shared storage.local", async () => {
    const sharedLocal = makeMemoryStorage();
    let seq = 1;
    const p1 = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, defaultName: "Safari" },
    );
    const p2 = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, defaultName: "Safari" },
    );

    const a = await p1.init();
    await p1.renameProfile(a.id, "Work");
    const createdB = await p2.createProfile("Personal");
    const b = await p2.selectProfile(createdB.id);
    assert.notEqual(a.id, b.id);
    assert.notEqual(a.name, b.name);

    await p1.updateSettings({ allowVisibleCapture: true });
    await p2.updateSettings({ allowVisibleCapture: false });

    assert.equal((await p1.getSettings()).allowVisibleCapture, true);
    assert.equal((await p2.getSettings()).allowVisibleCapture, false);
    assert.equal(sharedLocal.store[profileKey(a.id, "settings")].allowVisibleCapture, true);
    assert.equal(sharedLocal.store[profileKey(b.id, "settings")].allowVisibleCapture, false);
  });

  it("reuses Safari profile and prunes ghosts even when storage.session exists but is wiped on reload", async () => {
    const sharedLocal = makeMemoryStorage({
      "profiles:registry": {
        lastActiveProfileId: "p-11",
        profiles: {
          "p-1": { id: "p-1", name: "Safari", slug: "safari", createdAt: 100, lastUsedAt: 100 },
          "p-2": { id: "p-2", name: "Safari 2", slug: "safari-2", createdAt: 200, lastUsedAt: 200 },
          "p-11": { id: "p-11", name: "Safari 11", slug: "safari-11", createdAt: 300, lastUsedAt: 300 },
          "p-w": { id: "p-w", name: "Work", slug: "work", createdAt: 400, lastUsedAt: 400 },
        },
      },
    });
    const wipedSession = makeMemoryStorage();
    let created = 0;
    const pm = createProfileManager({ local: sharedLocal, session: wipedSession }, { makeId: () => `new-${++created}` });
    const active = await pm.init();
    assert.equal(created, 0);
    assert.equal(active.id, "p-1");
    assert.equal(active.name, "Safari");
    assert.equal(wipedSession.store["safariBrowse.instanceProfileId"], "p-1");
    const list = await pm.listProfiles();
    assert.deepEqual(list.map((p) => p.name), ["Safari", "Work"]);
  });

  it("reuses persisted profile and prunes unrenamed Safari N ghosts when storage.session is absent", async () => {
    const sharedLocal = makeMemoryStorage({
      "profiles:registry": {
        profiles: {
          "p-1": { id: "p-1", name: "Safari", slug: "safari", createdAt: 100, lastUsedAt: 100 },
          "p-2": { id: "p-2", name: "Safari 2", slug: "safari-2", createdAt: 200, lastUsedAt: 200 },
          "p-3": { id: "p-3", name: "Safari 3", slug: "safari-3", createdAt: 300, lastUsedAt: 300 },
          "p-w": { id: "p-w", name: "Work", slug: "work", createdAt: 400, lastUsedAt: 400 },
        },
      },
    });
    let created = 0;
    const pm1 = createProfileManager({ local: sharedLocal }, { makeId: () => `new-${++created}` });
    const active1 = await pm1.init();
    assert.equal(created, 0);
    assert.equal(active1.id, "p-1");
    const list1 = await pm1.listProfiles();
    assert.deepEqual(list1.map((p) => p.name), ["Safari", "Work"]);

    const pm2 = createProfileManager({ local: sharedLocal }, { makeId: () => `new-${++created}` });
    const active2 = await pm2.init();
    assert.equal(created, 0);
    assert.equal(active2.id, "p-1");
  });

  it("restores profile binding from storage.session across background restart", async () => {
    const sharedLocal = makeMemoryStorage();
    const session = makeMemoryStorage();
    const first = createProfileManager({ local: sharedLocal, session }, { makeId: () => "prof-stable" });
    await first.init();
    await first.renameProfile("prof-stable", "Research");

    const restarted = createProfileManager({ local: sharedLocal, session }, { makeId: () => "prof-other" });
    const loaded = await restarted.init();
    assert.equal(loaded.id, "prof-stable");
    assert.equal(loaded.name, "Research");
  });

  it("maps native SFExtensionProfileKey UUID deterministically across shared storage.local", async () => {
    const sharedLocal = makeMemoryStorage();
    let seq = 1;
    const workA = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, getNativeProfileKey: async () => "UUID-WORK" },
    );
    const personal = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, getNativeProfileKey: async () => "UUID-PERSONAL" },
    );
    const pWork = await workA.init();
    const pPersonal = await personal.init();
    assert.notEqual(pWork.id, pPersonal.id);
    assert.equal(sharedLocal.store["profiles:registry"].nativeKeyMap["UUID-WORK"], pWork.id);
    assert.equal(sharedLocal.store["profiles:registry"].nativeKeyMap["UUID-PERSONAL"], pPersonal.id);

    // Reloading with wiped storage.session stays bound to the exact same profile
    const workReloaded = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, getNativeProfileKey: async () => "UUID-WORK" },
    );
    assert.equal((await workReloaded.init()).id, pWork.id);

    // Ghost pruning must never remove a native-key-pinned profile named "Safari 2"
    const pPersonalReloaded = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, getNativeProfileKey: async () => { throw new Error("unsupported"); } },
    );
    await pPersonalReloaded.init();
    assert.ok(sharedLocal.store["profiles:registry"].profiles[pPersonal.id]);
  });

  it("updates nativeKeyMap when selectProfile switches profiles manually", async () => {
    const sharedLocal = makeMemoryStorage();
    let seq = 1;
    const pm = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, getNativeProfileKey: async () => "UUID-SWITCH" },
    );
    await pm.init();
    const alt = await pm.createProfile("Alt");
    await pm.selectProfile(alt.id);
    assert.equal(sharedLocal.store["profiles:registry"].nativeKeyMap["UUID-SWITCH"], alt.id);

    const reloaded = createProfileManager(
      { local: sharedLocal, session: makeMemoryStorage() },
      { makeId: () => `prof-${seq++}`, getNativeProfileKey: async () => "UUID-SWITCH" },
    );
    assert.equal((await reloaded.init()).id, alt.id);
  });
});

describe("native-messaging long-poll client", () => {
  it("runs hello -> poll -> concurrent rpc -> reply -> event with keepalive alarm", async () => {
    const sent = [];
    const timers = [];
    let pollCount = 0;
    const { promise: slowRpcGate, resolve: releaseSlowRpc } = Promise.withResolvers();
    const { promise: bothStarted, resolve: bothStartedResolve } = Promise.withResolvers();
    const started = [];

    let stopClient;
    const browser = makeMockBrowser({
      runtime: {
        id: "safari-browse-test",
        async sendNativeMessage(appId, msg) {
          assert.equal(appId, NATIVE_APP_ID);
          sent.push(msg);
          if (msg.type === "hello") {
            return { type: "hello_ok", browserId: "p-1", browserName: "Work" };
          }
          if (msg.type === "poll") {
            pollCount++;
            if (pollCount === 1) return { type: "rpc", id: "r1", method: "slow", params: {} };
            if (pollCount === 2) return { type: "rpc", id: "r2", method: "fast", params: {} };
            if (pollCount === 3) return { type: "noop" };
            return new Promise(() => {}); // park on long-poll until test stops client
          }
          return { type: "ack" };
        },
      },
    });

    const client = createNativeRelayClient({
      browser,
      getProfile: () => ({ id: "p-1", name: "Work" }),
      getCapabilities: () => ["evalMain", "webRequest", "upload", "visibleCapture"],
      setTimeout: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeout: () => {},
    });
    stopClient = () => client.stop();

    client.start(async (method) => {
      started.push(method);
      if (started.length === 2) bothStartedResolve();
      if (method === "slow") {
        await slowRpcGate;
        return { slow: true };
      }
      return { fast: true };
    });

    await bothStarted;
    client.emit("tab.lent", { tabId: 42 });
    releaseSlowRpc();
    await sleep(30);
    stopClient();

    assert.equal(browser.alarms.created.length, 1);
    assert.equal(browser.alarms.created[0].name, KEEPALIVE_ALARM_NAME);

    const hello = sent.find((m) => m.type === "hello");
    assert.equal(hello.profileId, "p-1");
    assert.equal(hello.profileName, "Work");
    assert.equal(hello.browser, "Safari");
    assert.equal(hello.helpersVersion, HELPERS_VERSION);

    const replies = sent.filter((m) => m.type === "reply");
    assert.equal(replies.length, 2);
    assert.equal(replies[0].id, "r2"); // fast finished before slow (concurrent!)
    assert.equal(replies[1].id, "r1");

    const ev = sent.find((m) => m.type === "event");
    assert.equal(ev.seq, 1);
    assert.equal(ev.event, "tab.lent");
    assert.deepEqual(ev.params, { tabId: 42 });
  });

  it("backs off exponentially on relay_offline responses", async () => {
    const delays = [];
    const browser = makeMockBrowser({
      runtime: {
        id: "safari-browse-test",
        async sendNativeMessage() {
          return { ok: false, error: { code: "relay_offline", message: "relay is not running" } };
        },
      },
    });
    const client = createNativeRelayClient({
      browser,
      baseBackoffMs: 100,
      maxBackoffMs: 400,
      setTimeout: (fn, ms) => {
        delays.push(ms);
        if (delays.length <= 4) queueMicrotask(fn);
        return delays.length;
      },
      clearTimeout: () => {},
    });

    client.start(async () => ({}));
    await sleep(30);
    client.stop();

    assert.deepEqual(delays.slice(0, 4), [100, 200, 400, 400]);
    assert.equal(client.getStatus().status, "offline");
    assert.match(client.getStatus().lastError, /not running/);
  });

  it("replies disconnected instead of dropping an RPC delivered on a superseded poll", async () => {
    const sent = [];
    const { promise: oldPollStarted, resolve: firstPollStarted } = Promise.withResolvers();
    const { promise: oldPollResult, resolve: releaseOldPoll } = Promise.withResolvers();
    let pollIdx = 0;

    const browser = makeMockBrowser({
      runtime: {
        id: "safari-browse-test",
        async sendNativeMessage(_appId, msg) {
          sent.push(msg);
          if (msg.type === "hello") {
            return { type: "hello_ok", browserId: "p-1", browserName: "Work" };
          }
          if (msg.type === "poll") {
            pollIdx++;
            if (pollIdx === 1) {
              firstPollStarted();
              return oldPollResult;
            }
            return new Promise(() => {});
          }
          return { type: "ack" };
        },
      },
    });

    const client = createNativeRelayClient({
      browser,
      getProfile: () => ({ id: "p-1", name: "Work" }),
    });
    client.start(async () => ({ ok: true }));
    await oldPollStarted;

    // Supersede the active poll, then let the old poll return an RPC
    client.reconnect();
    releaseOldPoll({ type: "rpc", id: "stale-rpc-1", method: "tabs.list", params: {} });
    await sleep(25);
    client.stop();

    const errReply = sent.find((m) => m.type === "reply" && m.id === "stale-rpc-1");
    assert.ok(errReply, "expected disconnected reply for superseded poll RPC");
    assert.equal(errReply.ok, false);
    assert.equal(errReply.error.code, "disconnected");
    assert.match(errReply.error.message, /reconnecting/i);
  });

  it("clears pendingEvents and resets eventSeq on reconnect before sending hello", async () => {
    const sent = [];
    let helloCount = 0;
    const { promise: eventAck, resolve: releaseEventAck } = Promise.withResolvers();
    const { promise: firstPoll, resolve: releaseFirstPoll } = Promise.withResolvers();
    const { promise: waitPoll, resolve: pollStarted } = Promise.withResolvers();

    const browser = makeMockBrowser({
      runtime: {
        id: "safari-browse-test",
        async sendNativeMessage(_appId, msg) {
          sent.push(msg);
          if (msg.type === "hello") {
            helloCount++;
            return { type: "hello_ok", browserId: "p-1", browserName: "Work" };
          }
          if (msg.type === "event" && msg.params?.tabId === 1) return eventAck;
          if (msg.type === "poll") {
            if (helloCount === 1) {
              pollStarted();
              return firstPoll;
            }
            return new Promise(() => {});
          }
          return { type: "ack" };
        },
      },
    });

    const client = createNativeRelayClient({
      browser,
      getProfile: () => ({ id: "p-1", name: "Work" }),
    });
    client.start(async () => ({ ok: true }));
    await waitPoll;

    // Emit two events: first is in-flight (blocked on ack), second stays queued in pendingEvents
    client.emit("tab.lent", { tabId: 1 });
    client.emit("tab.unshared", { tabId: 1 });
    assert.equal(client.getEventSeq(), 2);

    const eventsBeforeReconnect = sent.filter((m) => m.type === "event").length;
    assert.equal(eventsBeforeReconnect, 1);

    client.reconnect();
    releaseEventAck({ type: "ack" });
    releaseFirstPoll({ type: "noop" });
    await sleep(25);

    assert.equal(client.getEventSeq(), 0);
    // The queued second pre-disconnect event must NEVER have been sent on the new session!
    assert.equal(sent.filter((m) => m.type === "event").length, 1);

    client.emit("tab.lent", { tabId: 2 });
    await sleep(20);
    client.stop();

    const evs = sent.filter((m) => m.type === "event");
    assert.equal(evs.length, 2);
    assert.equal(evs[1].seq, 1);
    assert.equal(evs[1].params.tabId, 2);
  });
});

describe("permission diagnostics and capability detection", () => {
  it("detects Safari per-site permission errors and formats actionable advice", () => {
    const url = "https://github.com/anomalyco/browse";
    assert.equal(isSafariPermissionError(new Error("Missing host permission for the tab"), url), true);
    assert.equal(isSafariPermissionError(new Error("You do not have permission to access this website"), url), true);
    assert.equal(isSafariPermissionError(new Error("No tab with id: 3"), url), false);
    assert.equal(isSafariPermissionError(new Error("Missing host permission"), "about:blank"), false);

    const formatted = formatPermissionError(url, new Error("Missing host permission"));
    assert.equal(formatted.code, "permission_denied");
    assert.match(formatted.message, /github\.com/);
    assert.match(formatted.message, /Safari -> Settings -> Extensions/);
  });

  it("reports capabilities via feature detection", () => {
    const full = makeMockBrowser();
    assert.deepEqual(detectCapabilities(full), ["evalMain", "upload", "webRequest", "visibleCapture"]);

    const minimal = makeMockBrowser({ scripting: undefined, webRequest: undefined });
    delete minimal.tabs.captureVisibleTab;
    assert.deepEqual(detectCapabilities(minimal), ["upload"]);
  });

  it("surfaces permission_denied from frame.rpc when tabs.sendMessage fails on HTTP tab", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 1, windowId: 1, url: "https://example.org/app", active: true }],
      { grantTabs: [{ id: 1, source: "lent" }] },
    );
    browser.tabs.sendMessage = async () => {
      throw new Error("You do not have permission to access this website");
    };
    await assert.rejects(
      () => ctrl.handleRpc("frame.rpc", { tabId: 1, action: "ping" }),
      (err) => err.code === "permission_denied" && err.message.includes("example.org") && err.message.includes("Safari -> Settings -> Extensions"),
    );
  });

  it("checkSiteAccess queries browser.permissions.contains", async () => {
    const browser = makeMockBrowser({
      permissions: {
        async contains({ origins }) {
          return origins[0] === "https://allowed.test/*";
        },
      },
    });
    const ok = await checkSiteAccess(browser, "https://allowed.test/page");
    assert.equal(ok.granted, true);
    const denied = await checkSiteAccess(browser, "https://blocked.test/page");
    assert.equal(denied.granted, false);
    assert.match(denied.hint, /blocked\.test/);
  });
});

describe("screenshot opt-in and active-tab guard", () => {
  it("refuses screenshots unless opt-in and active, and focuses only when focusTab: true", async () => {
    let userAllow = false;
    const { browser, ctrl } = setupController(
      [
        { id: 1, windowId: 1, url: "https://example.com", active: false },
        { id: 2, windowId: 1, url: "https://other.com", active: true },
      ],
      { grantTabs: [1], getSettings: async () => ({ allowVisibleCapture: userAllow }) },
    );

    await assert.rejects(
      () => ctrl.handleRpc("tabs.screenshot", { tabId: 1 }),
      (err) => err.code === "refused" && /allow active-tab screenshots/i.test(err.message),
    );

    // Passing params.allowVisibleCapture: true alone must NOT bypass the extension setting.
    await assert.rejects(
      () => ctrl.handleRpc("tabs.screenshot", { tabId: 1, allowVisibleCapture: true, focusTab: true }),
      (err) => err.code === "refused" && /extension settings/i.test(err.message),
    );

    userAllow = true;
    await assert.rejects(
      () => ctrl.handleRpc("tabs.screenshot", { tabId: 1 }),
      (err) => err.code === "refused" && /not active/i.test(err.message),
    );

    const focusedShot = await ctrl.handleRpc("tabs.screenshot", {
      tabId: 1,
      focusTab: true,
      format: "jpeg",
      quality: 80,
    });
    assert.equal(focusedShot.format, "jpeg");
    assert.equal(focusedShot.mimeType, "image/jpeg");
    assert.equal(focusedShot.activeFocused, true);
    assert.equal(focusedShot.base64, "iVBORw0KGgo=");
    assert.equal(focusedShot.url, "https://example.com");
    assert.equal(browser._tabs.get(1).active, true);

    const settingsShot = await ctrl.handleRpc("tabs.screenshot", { tabId: 1 });
    assert.equal(settingsShot.activeFocused, false);
    assert.equal(settingsShot.mimeType, "image/png");
    assert.equal(settingsShot.url, "https://example.com");

    // Returns post-capture URL when tab navigates during captureVisibleTab
    browser.tabs.captureVisibleTab = async () => {
      browser._tabs.get(1).url = "https://post-nav.example/secret";
      return "data:image/png;base64,POSTNAV";
    };
    const postNavShot = await ctrl.handleRpc("tabs.screenshot", { tabId: 1 });
    assert.equal(postNavShot.url, "https://post-nav.example/secret");
  });

  it("discards screenshot and throws stale when active tab changes during captureVisibleTab", async () => {
    const { browser, ctrl } = setupController(
      [
        { id: 1, windowId: 1, url: "https://example.com", active: true },
        { id: 2, windowId: 1, url: "https://private.example", active: false },
      ],
      {
        grantTabs: [1],
        getSettings: async () => ({ allowVisibleCapture: true }),
      },
    );
    browser.tabs.captureVisibleTab = async () => {
      // Simulate user switching tabs mid-capture
      browser._tabs.get(1).active = false;
      browser._tabs.get(2).active = true;
      return "data:image/png;base64,SECRET";
    };
    await assert.rejects(
      () => ctrl.handleRpc("tabs.screenshot", { tabId: 1 }),
      (err) => err.code === "stale" && /active tab changed/i.test(err.message),
    );
  });
});

describe("webRequest feature detection and metadata-only redaction", () => {
  it("handles missing webRequest gracefully and refuses capture leases cleanly", async () => {
    const browser = makeMockBrowser({ webRequest: undefined });
    const net = createNetworkManager({ browser });
    assert.equal(net.hasWebRequest(), false);
    net.grantTab(1, "created");
    assert.throws(
      () => net.enableCaptureLease(1),
      (err) => err.code === "unsupported",
    );
  });

  it("strips sensitive headers in metadata-only mode and redacts URLs", () => {
    const browser = makeMockBrowser();
    const events = [];
    const net = createNetworkManager({ browser });
    net.attachListeners((event, params) => events.push({ event, params }));
    net.grantTab(1, "created");
    net.enableCaptureLease(1);

    const beforeReq = [...browser.webRequest.onBeforeRequest.listeners][0];
    const respStarted = [...browser.webRequest.onResponseStarted.listeners][0];
    beforeReq({ tabId: 1, requestId: "99", url: "https://user:pass@api.test/x?token=abc&ok=1#access_token=t1", method: "POST", type: "xmlhttprequest" });
    respStarted({
      tabId: 1,
      requestId: "99",
      statusCode: 200,
      statusLine: "HTTP/1.1 200 OK",
      responseHeaders: [
        { name: "Content-Type", value: "application/json" },
        { name: "Location", value: "https://user:pass@redirect.test/cb?access_token=tok&ok=1" },
        { name: "Set-Cookie", value: "sid=secret" },
        { name: "Set-Cookie2", value: "sid2=secret" },
        { name: "Authorization", value: "Bearer xyz" },
        { name: "X-API-Key", value: "k-123" },
        { name: "X-Auth-Token", value: "tok-123" },
        { name: "X-CSRF-Token", value: "csrf-123" },
        { name: "X-Session-Token", value: "sess-123" },
        { name: "X-Custom-Secret", value: "s-123" },
        { name: "X-Custom", value: "hidden-in-metadata-mode" },
      ],
    });

    assert.equal(browser.webRequest.onSendHeaders.listeners.size, 0);
    assert.equal(events[0].event, "net.started");
    assert.equal(
      events[0].params.url,
      "https://[REDACTED]@api.test/x?token=[REDACTED]&ok=1#access_token=[REDACTED]",
    );
    assert.equal(events[1].event, "net.headers");
    assert.deepEqual(events[1].params.headers, [
      ["Content-Type", "application/json"],
      ["Location", "https://[REDACTED]@redirect.test/cb?access_token=[REDACTED]&ok=1"],
    ]);

    assert.equal(redactUrl("https://example.com?email=a@b.com"), "https://example.com?email=a@b.com");
    assert.equal(
      redactUrl("https://user:pass@evil.com\\@allowed.test/?%74oken=s1&client_secret=s2&X-Amz-Signature=s3&session_id=s4#/oauth?access_token=s5&ok=1"),
      "https://[REDACTED]@evil.com\\@allowed.test/?%74oken=[REDACTED]&client_secret=[REDACTED]&X-Amz-Signature=[REDACTED]&session_id=[REDACTED]#/oauth?access_token=[REDACTED]&ok=1",
    );
    assert.equal(
      redactUrl("https://storage.example/obj?x-goog-signature=sig123&x-goog-credential=cred456&req_signature=s7&user_credentials=c8&ok=1#my_signature=f1&client_credential=f2"),
      "https://storage.example/obj?x-goog-signature=[REDACTED]&x-goog-credential=[REDACTED]&req_signature=[REDACTED]&user_credentials=[REDACTED]&ok=1#my_signature=[REDACTED]&client_credential=[REDACTED]",
    );
    assert.equal(isSensitiveHeader("X-Custom-Api-Token"), true);
    assert.equal(isSensitiveHeader("X-Request-Id"), false);

    // webNavigation events and popup grant propagation fire for authorized/lent tabs without tabs.attach
    browser.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, parentFrameId: -1, url: "https://example.com/a" });
    browser.webNavigation.onCompleted.emit({ tabId: 1, frameId: 0, url: "https://example.com/a" });
    assert.ok(events.some((e) => e.event === "nav.committed" && e.params.tabId === 1));
    assert.ok(events.some((e) => e.event === "nav.completed" && e.params.tabId === 1));

    net.grantTab(5, "lent");
    browser.tabs.onCreated.emit({ id: 6, openerTabId: 5, windowId: 1, url: "https://example.com/popup" });
    assert.equal(net.isAuthorized(6), true);
    assert.equal(net.getTabGrant(6).source, "popup");
    assert.ok(events.some((e) => e.event === "tab.created" && e.params.tabId === 6));
  });

  it("emits tab.lent and tab.unshared via setTabAuthorization", async () => {
    const browser = makeMockBrowser();
    browser._tabs.set(7, { id: 7, windowId: 1, url: "https://example.com", title: "Ex" });
    const events = [];
    const net = createNetworkManager({ browser });
    net.attachListeners((event, params) => events.push({ event, params }));

    const grant = await setTabAuthorization(
      { net, isConnected: () => true, emit: (e, p) => events.push({ event: e, params: p }), getTab: (id) => browser.tabs.get(id) },
      { tabId: 7, authorized: true },
    );
    assert.equal(grant.ok, true);
    assert.equal(events[0].event, "tab.lent");

    const revoke = await setTabAuthorization(
      { net, isConnected: () => true, emit: (e, p) => events.push({ event: e, params: p }), getTab: (id) => browser.tabs.get(id) },
      { tabId: 7, authorized: false },
    );
    assert.equal(revoke.ok, true);
    assert.equal(events[1].event, "tab.unshared");
  });

  it("supports captureNetwork start/status/stop returning buffered redacted entries", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 12, windowId: 1, url: "https://example.com", title: "Ex", status: "complete" }],
      { grantTabs: [12] },
    );

    const startRes = await ctrl.handleRpc("tabs.captureNetwork", { tabId: 12, action: "start" });
    assert.equal(startRes.active, true);

    const beforeReq = [...browser.webRequest.onBeforeRequest.listeners][0];
    const completed = [...browser.webRequest.onCompleted.listeners][0];
    beforeReq({ tabId: 12, requestId: "req-42", url: "https://example.com/data", method: "GET", type: "fetch" });
    completed({
      tabId: 12,
      requestId: "req-42",
      statusCode: 200,
      responseHeaders: [
        { name: "Content-Type", value: "application/json" },
        { name: "Set-Cookie", value: "secret=1" },
      ],
    });

    const statusRes = await ctrl.handleRpc("tabs.captureNetwork", { tabId: 12, action: "status" });
    assert.equal(statusRes.active, true);
    assert.equal(statusRes.entries.length, 1);
    assert.equal(statusRes.entries[0].url, "https://example.com/data");
    assert.equal(statusRes.entries[0].status, 200);
    assert.deepEqual(statusRes.entries[0].headers, [["Content-Type", "application/json"]]);

    const stopRes = await ctrl.handleRpc("tabs.captureNetwork", { tabId: 12, action: "stop" });
    assert.equal(stopRes.active, false);
    assert.equal(stopRes.entries.length, 1);
  });

  it("preserves redacted redirectOf in captureNetwork status and stop entries", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 13, windowId: 1, url: "https://example.com", title: "Ex", status: "complete" }],
      { grantTabs: [13] },
    );

    await ctrl.handleRpc("tabs.captureNetwork", { tabId: 13, action: "start" });

    const beforeReq = [...browser.webRequest.onBeforeRequest.listeners][0];
    const beforeRedirect = [...browser.webRequest.onBeforeRedirect.listeners][0];
    const completed = [...browser.webRequest.onCompleted.listeners][0];

    beforeReq({
      tabId: 13,
      requestId: "req-redir",
      url: "https://start.example/login?x-goog-credential=secret-cred&ok=1",
      method: "GET",
      type: "main_frame",
    });
    beforeRedirect({
      tabId: 13,
      requestId: "req-redir",
      url: "https://start.example/login?x-goog-credential=secret-cred&ok=1",
      statusCode: 302,
      responseHeaders: [{ name: "Location", value: "https://dest.example/cb?req_signature=sig-1" }],
    });
    beforeReq({
      tabId: 13,
      requestId: "req-redir",
      url: "https://dest.example/cb?req_signature=sig-1",
      method: "GET",
      type: "main_frame",
    });
    completed({
      tabId: 13,
      requestId: "req-redir",
      statusCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html" }],
    });

    const statusRes = await ctrl.handleRpc("tabs.captureNetwork", { tabId: 13, action: "status" });
    assert.equal(statusRes.entries.length, 2);
    assert.equal("redirectOf" in statusRes.entries[0], false);
    assert.equal(
      statusRes.entries[1].redirectOf,
      "https://start.example/login?x-goog-credential=[REDACTED]&ok=1",
    );
    assert.equal(statusRes.entries[1].url, "https://dest.example/cb?req_signature=[REDACTED]");

    const stopRes = await ctrl.handleRpc("tabs.captureNetwork", { tabId: 13, action: "stop" });
    assert.equal(stopRes.entries.length, 2);
    assert.equal(
      stopRes.entries[1].redirectOf,
      "https://start.example/login?x-goog-credential=[REDACTED]&ok=1",
    );
  });
});

describe("live contract alignment (evalMain, frame.rpc args, transient undefined retry)", () => {
  it("binds docToken automatically for frame.evalMain when expectedDocToken is omitted and accepts expression", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 20, windowId: 1, url: "https://example.com", title: "Example", status: "complete" }],
      { grantTabs: [20] },
    );
    browser.tabs.sendMessage = async () => ({ ok: true, docToken: "tok-live-1", result: { ok: true } });
    browser.scripting = {
      executeScript: async ({ args }) => {
        assert.equal(args[1], "document.title");
        return [{ result: { ok: true, value: "Example Domain" } }];
      },
    };

    const res = await ctrl.handleRpc("frame.evalMain", { tabId: 20, expression: "document.title", world: "main" });
    assert.equal(res.docToken, "tok-live-1");
    assert.deepEqual(res.result, { kind: "json", value: "Example Domain" });
  });

  it("retries sendMessage when Safari temporarily returns undefined and accepts frame.rpc args", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 21, windowId: 1, url: "https://example.com", title: "Example", status: "complete" }],
      { grantTabs: [21] },
    );
    let calls = 0;
    browser.tabs.sendMessage = async (_tabId, msg) => {
      calls++;
      if (calls === 1) return undefined;
      assert.equal(msg.action, "click");
      assert.equal(msg.payload.ref, "e13");
      return { ok: true, docToken: "tok-21", result: { clicked: true } };
    };

    const res = await ctrl.handleRpc("frame.rpc", { tabId: 21, action: "click", args: { ref: "e13" } });
    assert.equal(calls >= 2, true);
    assert.deepEqual(res.result, { clicked: true });
  });

  it("fails closed on CSP unsafe-eval and validates eval world case-insensitively", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 22, windowId: 1, url: "https://www.reddit.com/r/Qwen_AI/", title: "Reddit", status: "complete" }],
      { grantTabs: [{ id: 22, source: "lent" }] },
    );
    browser.tabs.sendMessage = async () => ({ ok: true, docToken: "tok-csp-22", result: { ok: true } });
    browser.scripting = {
      executeScript: async () => [
        {
          result: {
            ok: false,
            error: {
              code: "js_error",
              name: "EvalError",
              message: "Refused to evaluate a string as JavaScript because 'unsafe-eval' or 'trusted-types-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src 'self'\".",
            },
          },
        },
      ],
    };
    const listeners = new Set();
    browser.runtime = {
      ...browser.runtime,
      onMessage: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
    };
    let tabsExecuteCalls = 0;
    browser.tabs.executeScript = async () => {
      tabsExecuteCalls++;
      return [];
    };

    // Non-MAIN world refused case-insensitively
    await assert.rejects(
      () => ctrl.handleRpc("frame.evalMain", { tabId: 22, expression: "document.title", world: "ISOLATED" }),
      (err) => err.code === "refused" && /world/i.test(err.message),
    );

    // Default CSP hit fails closed
    await assert.rejects(
      () => ctrl.handleRpc("frame.evalMain", { tabId: 22, expression: "document.title", world: "MAIN" }),
      (err) => err.code === "refused" && /disabled for security/i.test(err.message),
    );

    // Extra/unknown fallback options cannot bypass MAIN-world-only eval; isolated-world eval is always refused
    await assert.rejects(
      () => ctrl.handleRpc("frame.evalMain", {
        tabId: 22,
        expression: "document.title",
        world: "main",
        allowIsolatedEvalFallback: true,
        awaitPromise: true,
      }),
      (err) => err.code === "refused" && /disabled for security/i.test(err.message),
    );
    assert.equal(tabsExecuteCalls, 0);
    assert.equal(listeners.size, 0);
  });

  it("forwards awaitPromise on packaged frame.rpc calls", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 25, windowId: 1, url: "https://example.com/", title: "Ex", status: "complete" }],
      { grantTabs: [25] },
    );
    let capturedPayload = null;
    browser.tabs.sendMessage = async (_tabId, msg) => {
      capturedPayload = msg.payload;
      return { ok: true, docToken: "tok-pkg-25", result: { kind: "json", value: "continue" } };
    };

    const res = await ctrl.handleRpc("frame.rpc", {
      tabId: 25,
      action: "packaged",
      script: "handoff-wait",
      args: ["id-1", 1000],
      awaitPromise: true,
    });
    assert.equal(res.docToken, "tok-pkg-25");
    assert.equal(capturedPayload.name, "handoff-wait");
    assert.deepEqual(capturedPayload.args, ["id-1", 1000]);
    assert.equal(capturedPayload.awaitPromise, true);
  });

  it("fails fast with permission_denied when permissions.contains returns false", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 23, windowId: 1, url: "https://example.com/", title: "Example Domain", status: "complete" }],
      { grantTabs: [23] },
    );
    let sendCalls = 0;
    browser.tabs.sendMessage = async () => {
      sendCalls++;
      return undefined;
    };
    browser.permissions = { contains: async () => false };

    await assert.rejects(
      () => ctrl.handleRpc("frame.rpc", { tabId: 23, action: "ping" }),
      (err) => err && err.code === "permission_denied" && /example\.com/.test(err.message),
    );
    // 1 attempt: { frameId: 0 } followed by fallback without frameId before failing fast.
    assert.equal(sendCalls, 2);
  });

  it("preserves injection error instead of overwriting with empty response from content script", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 24, windowId: 1, url: "https://example.com/", title: "Example Domain", status: "complete" }],
      { grantTabs: [24] },
    );
    browser.tabs.sendMessage = async () => undefined;
    browser.permissions = { contains: async () => true };
    browser.scripting = {
      executeScript: async () => {
        throw new Error("Safari scripting injection failed unexpectedly");
      },
    };

    await assert.rejects(
      () => ctrl.handleRpc("frame.rpc", { tabId: 24, action: "ping" }),
      (err) => err && err.code === "stale" && /Safari scripting injection failed unexpectedly/.test(err.message),
    );
  });

  it("falls back to sendMessage without frameId:0 and re-injects after URL leaves about:blank", async () => {
    const { browser, net, ctrl } = setupController(
      [{ id: 26, windowId: 1, url: "https://example.com/", title: "Example", status: "complete" }],
      { grantTabs: [26] },
    );
    const sendCalls = [];
    browser.tabs.sendMessage = async (_tabId, _msg, opts) => {
      sendCalls.push(opts ?? null);
      if (opts && opts.frameId === 0) return undefined;
      return { ok: true, docToken: "tok-26", result: { ok: true } };
    };
    const res = await ctrl.handleRpc("frame.rpc", { tabId: 26, action: "ping" });
    assert.equal(res.docToken, "tok-26");
    assert.ok(sendCalls.some((c) => c === null));

    // Re-inject when URL transitions after an earlier injection.
    const tab2 = { id: 27, windowId: 1, url: "https://one.example/", title: "One", status: "complete" };
    browser._tabs.set(27, tab2);
    const injectedUrls = [];
    let attempt = 0;
    browser.tabs.sendMessage = async () => {
      attempt++;
      if (attempt <= 2) {
        tab2.url = "https://two.example/";
        return undefined;
      }
      return { ok: true, docToken: "tok-27", result: { ok: true } };
    };
    browser.scripting = {
      executeScript: async () => {
        injectedUrls.push(tab2.url);
        return [];
      },
    };
    net.grantTab(27, "created");
    const res2 = await ctrl.handleRpc("frame.rpc", { tabId: 27, action: "ping" });
    assert.equal(res2.docToken, "tok-27");
    assert.ok(injectedUrls.length >= 1);
  });

  it("dispatches via scripting.executeScript when sendMessage returns undefined on a loaded tab", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 28, windowId: 1, url: "https://example.com/", title: "Example", status: "complete" }],
      { grantTabs: [28] },
    );
    browser.tabs.sendMessage = async () => undefined;
    let scriptingCalls = 0;
    browser.scripting = {
      executeScript: async ({ args }) => {
        scriptingCalls++;
        assert.equal(args[0], "snapshotCapture");
        return [{ result: { ok: true, docToken: "tok-direct-28", result: { ariaYaml: "- heading \"Example Domain\"" } } }];
      },
    };
    const res = await ctrl.handleRpc("frame.rpc", { tabId: 28, action: "snapshotCapture" });
    assert.equal(scriptingCalls, 1);
    assert.equal(res.docToken, "tok-direct-28");
    assert.equal(res.result.ariaYaml, "- heading \"Example Domain\"");
  });

  it("supports frame.evalMain with arg and ref/selector marker and sends clearEvalTarget if executeScript throws", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 29, windowId: 7, url: "https://example.com/", title: "Example", status: "complete", active: false }],
      { grantTabs: [29] },
    );
    const marked = [];
    const cleared = [];
    browser.tabs.sendMessage = async (_tabId, msg) => {
      assert.equal(msg.topFrameOnly, true);
      if (msg.action === "markEvalTarget") {
        marked.push(msg.payload);
        return { ok: true, docToken: "tok-29", result: { ok: true, marked: true } };
      }
      if (msg.action === "clearEvalTarget") {
        cleared.push(msg.payload);
        return { ok: true, docToken: "tok-29", result: { ok: true, removed: 1 } };
      }
      return { ok: true, docToken: "tok-29", result: { ok: true } };
    };
    const seenArgs = [];
    browser.scripting = {
      executeScript: async ({ args }) => {
        seenArgs.push(args);
        return [{ result: { ok: true, value: 42 } }];
      },
    };

    // Function-with-arg eval (page.evaluate(fn, arg))
    await ctrl.handleRpc("frame.evalMain", { tabId: 29, expression: "(__e, __a) => __a.v + 1", arg: { v: 41 } });
    assert.equal(seenArgs[0][0], true);
    assert.deepEqual(seenArgs[0][2], [{ kind: "json", value: null }, { kind: "json", value: { v: 41 } }]);

    // Element-targeted eval (locator.textContent())
    await ctrl.handleRpc("frame.evalMain", { tabId: 29, expression: "(el) => el.textContent", ref: "e13" });
    assert.equal(marked.length, 1);
    assert.equal(marked[0].ref, "e13");
    assert.equal(seenArgs[1][4], marked[0].markerId);

    // Best-effort clearEvalTarget when scripting.executeScript itself throws
    browser.scripting = {
      executeScript: async () => {
        throw new Error("injection crashed");
      },
    };
    await assert.rejects(
      () => ctrl.handleRpc("frame.evalMain", { tabId: 29, expression: "(el) => el.textContent", ref: "e13" }),
      (err) => err.message.includes("injection crashed"),
    );
    assert.equal(cleared.length, 1);
    assert.equal(cleared[0].markerId, marked[1].markerId);
  });

  it("cleans up data-sbx-eval-target in Shadow DOM even when user code throws", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 30, windowId: 1, url: "https://example.com", title: "Example", status: "complete" }],
      { grantTabs: [30] },
    );
    browser.tabs.sendMessage = async (_tabId, msg) => {
      if (msg.action === "markEvalTarget") {
        return { ok: true, docToken: "tok-30", result: { ok: true, marked: true, markerId: msg.payload.markerId } };
      }
      return { ok: true, docToken: "tok-30", result: { ok: true } };
    };

    const targetAttrs = new Map();
    const shadowTarget = {
      getAttribute: (k) => targetAttrs.get(k) ?? null,
      removeAttribute: (k) => targetAttrs.delete(k),
    };
    const shadowRoot = {
      querySelector: (sel) => (sel.includes(targetAttrs.get("data-sbx-eval-target") || "__nope__") ? shadowTarget : null),
      querySelectorAll: (sel) => (sel.includes(targetAttrs.get("data-sbx-eval-target") || "__nope__") ? [shadowTarget] : []),
    };
    const origDoc = globalThis.document;
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === "*" ? [{ shadowRoot }] : []),
    };

    try {
      browser.scripting = {
        executeScript: async ({ func, args }) => {
          targetAttrs.set("data-sbx-eval-target", args[4]);
          const result = await func(...args);
          return [{ result }];
        },
      };
      await assert.rejects(
        () => ctrl.handleRpc("frame.evalMain", { tabId: 30, ref: "e1", expression: "(el) => { throw new Error('boom'); }" }),
        (err) => err.message.includes("boom"),
      );
      assert.equal(targetAttrs.has("data-sbx-eval-target"), false, "marker must be removed in finally");
    } finally {
      globalThis.document = origDoc;
    }
  });

  it("evaluates MAIN-world call expressions ending with a trailing // line comment without SyntaxError", async () => {
    const { browser, ctrl } = setupController(
      [{ id: 31, windowId: 1, url: "https://example.com", title: "Example", status: "complete" }],
      { grantTabs: [31] },
    );
    browser.tabs.sendMessage = async () => ({ ok: true, docToken: "tok-31", result: { ok: true } });
    browser.scripting = {
      executeScript: async ({ func, args }) => {
        const result = await func(...args);
        return [{ result }];
      },
    };

    const res = await ctrl.handleRpc("frame.evalMain", {
      tabId: 31,
      expression: "(__el, arg) => arg.n * 2 // trailing single-line comment",
      arg: { n: 21 },
    });
    assert.equal(res.docToken, "tok-31");
    assert.deepEqual(res.result, { kind: "json", value: 42 });
  });
});

describe("navigation waiting and post-navigation url/title", () => {
  function setupNavController(initialUrl = "https://before.test/", initialTitle = "Before") {
    const ctx = setupController(
      [{ id: 40, windowId: 1, url: initialUrl, title: initialTitle, active: true, status: "complete" }],
      { grantTabs: [40] },
    );
    ctx.browser.tabs.onUpdated = makeEventTarget();
    ctx.browser.webNavigation.onBeforeNavigate = makeEventTarget();
    return ctx;
  }

  it("returns live post-navigation url/title from tabs.create and openTabInNewWindow", async () => {
    const { browser, ctrl } = setupNavController();
    browser.tabs.create = async (opts = {}) => {
      const id = 40;
      browser._tabs.set(id, { id, windowId: 1, url: "https://final.test/landed", title: "Landed", active: Boolean(opts.active), status: "complete" });
      return { id, windowId: 1, url: "about:blank", title: "", active: Boolean(opts.active) };
    };
    const created = await ctrl.handleRpc("tabs.create", { url: "https://start.test/", waitUntil: "load", timeoutMs: 200 });
    assert.equal(created.url, "https://final.test/landed");
    assert.equal(created.title, "Landed");

    browser.tabs.create = async () => { throw new Error("no normal window"); };
    browser.windows.getAll = async () => [];
    browser.windows.create = async () => {
      const id = 41;
      browser._tabs.set(id, { id, windowId: 9, url: "about:blank", title: "", active: true, status: "loading" });
      scheduleNav(browser, id, { url: "https://win.test/ready", title: "Win Ready", delayMs: 15 });
      return { id: 9, tabs: [{ id, windowId: 9, url: "about:blank", title: "", active: true }] };
    };
    const winTab = await ctrl.handleRpc("tabs.create", { url: "https://win.test/start", waitUntil: "load", timeoutMs: 500 });
    assert.equal(winTab.url, "https://win.test/ready");
    assert.equal(winTab.title, "Win Ready");
  });

  for (const tc of [
    {
      name: "tabs.navigate waits for load after arming listeners",
      method: "tabs.navigate",
      params: { tabId: 40, url: "https://go.test/", waitUntil: "load", timeoutMs: 500 },
      nav: { url: "https://after.test/ok", title: "After Nav", events: ["onCommitted", "onDOMContentLoaded", "onCompleted"] },
      checkListeners: true,
    },
    {
      name: "tabs.navigate waitUntil: commit resolves on onCommitted",
      method: "tabs.navigate",
      params: { tabId: 40, url: "https://commit.test/", waitUntil: "commit", timeoutMs: 500 },
      nav: { url: "https://commit.test/1", title: "Commit", status: "loading", events: ["onCommitted"] },
    },
    {
      name: "tabs.navigate waitUntil: domcontentloaded resolves on onDOMContentLoaded",
      method: "tabs.navigate",
      params: { tabId: 40, url: "https://dcl.test/", waitUntil: "domcontentloaded", timeoutMs: 500 },
      nav: { url: "https://dcl.test/1", title: "DCL", status: "loading", events: ["onDOMContentLoaded"] },
    },
    {
      name: "tabs.reload waits for load and returns live url/title",
      method: "tabs.reload",
      params: { tabId: 40, waitUntil: "load", timeoutMs: 500 },
      nav: { url: "https://reloaded.test/", title: "Reloaded", events: ["onCompleted"] },
    },
    {
      name: "tabs.history waits and returns live url/title",
      method: "tabs.history",
      params: { tabId: 40, delta: -1, waitUntil: "load", timeoutMs: 500 },
      nav: { url: "https://back.test/", title: "Back Page", events: ["onCommitted", "onCompleted"] },
    },
    {
      name: "tabs.navigate ignores trailing stale events for beforeUrl",
      method: "tabs.navigate",
      params: { tabId: 40, url: "https://real-new.test/", waitUntil: "load", timeoutMs: 500 },
      nav: {
        url: "https://real-new.test/",
        title: "Real New",
        delayMs: 25,
        events: ["onBeforeNavigate", "onCompleted"],
        before: [
          ["onCompleted", { url: "https://before.test/" }],
          ["onHistoryStateUpdated", { url: "https://before.test/" }],
        ],
      },
    },
    {
      name: "cross-document tabs.navigate ignores outgoing pushState/hashchange",
      method: "tabs.navigate",
      params: { tabId: 40, url: "https://other-origin.test/landed", waitUntil: "load", timeoutMs: 500 },
      nav: {
        url: "https://other-origin.test/landed",
        title: "Other",
        delayMs: 25,
        events: ["onCommitted", "onCompleted"],
        before: [
          ["onHistoryStateUpdated", { url: "https://before.test/state-2" }],
          ["onReferenceFragmentUpdated", { url: "https://before.test/state-2#hash" }],
        ],
      },
    },
    {
      name: "tabs.reload ignores outgoing onHistoryStateUpdated and onUpdated(complete)",
      method: "tabs.reload",
      params: { tabId: 40, waitUntil: "load", timeoutMs: 500 },
      nav: {
        url: "https://before.test/reloaded",
        title: "Reloaded2",
        delayMs: 25,
        events: ["onBeforeNavigate", "onUpdated"],
        before: [
          ["onHistoryStateUpdated", { url: "https://before.test/state-2" }],
          ["onUpdated", { changeInfo: { status: "complete", url: "https://before.test/state-2" }, tab: { id: 40, url: "https://before.test/state-2", status: "complete" } }],
        ],
      },
    },
    {
      name: "tabs.reload waitUntil: commit ignores outgoing changeInfo.url before nav starts",
      method: "tabs.reload",
      params: { tabId: 40, waitUntil: "commit", timeoutMs: 500 },
      nav: {
        url: "https://before.test/reloaded-commit",
        title: "ReloadedCommit",
        status: "loading",
        delayMs: 25,
        events: ["onBeforeNavigate", "onCommitted"],
        before: [
          ["onUpdated", { changeInfo: { url: "https://before.test/push-state-old" }, tab: { id: 40, url: "https://before.test/push-state-old", status: "complete" } }],
        ],
      },
    },
    {
      name: "same-URL tabs.navigate waitUntil: commit ignores stale onUpdated({ url: beforeUrl })",
      method: "tabs.navigate",
      params: { tabId: 40, url: "https://before.test/", waitUntil: "commit", timeoutMs: 500 },
      nav: {
        url: "https://before.test/",
        title: "Same",
        delayMs: 25,
        events: ["onBeforeNavigate", "onCommitted"],
        before: [
          ["onUpdated", { changeInfo: { url: "https://before.test/" }, tab: { id: 40, url: "https://before.test/", status: "complete" } }],
        ],
      },
    },
  ]) {
    it(tc.name, async () => {
      const { browser, ctrl } = setupNavController();
      const origUpdate = browser.tabs.update.bind(browser.tabs);
      if (tc.method === "tabs.navigate") {
        browser.tabs.update = async (id, patch) => {
          if (tc.checkListeners) {
            assert.ok(browser.webNavigation.onCompleted.listeners.size > 0, "navigation listeners must be armed before tabs.update");
          }
          scheduleNav(browser, id, tc.nav);
          return origUpdate(id, patch);
        };
      } else if (tc.method === "tabs.reload") {
        browser.tabs.reload = async (id) => scheduleNav(browser, id, tc.nav);
      } else {
        browser.tabs.goBack = async (id) => scheduleNav(browser, id, tc.nav);
      }
      const res = await ctrl.handleRpc(tc.method, tc.params);
      assert.equal(res.ok, true);
      assert.equal(res.url, tc.nav.url);
      assert.equal(res.title, tc.nav.title);
    });
  }

  it("handles networkidle, revoked errors, closed tab on goBack, revokeTab cleanup, and invalid frameId/methods", async () => {
    const { browser, net, ctrl } = setupNavController();
    const origUpdate = browser.tabs.update.bind(browser.tabs);

    // waitUntil: "networkidle" sends wait_for networkidle after load complete
    let sawNetIdle = false;
    browser.tabs.sendMessage = async (_id, msg) => {
      if (msg.action === "wait_for" && msg.payload?.state === "networkidle") sawNetIdle = true;
      return { ok: true, docToken: "tok-idle", result: { ok: true } };
    };
    browser.tabs.update = async (id, patch) => {
      scheduleNav(browser, id, { url: "https://idle.test/1", title: "Idle" });
      return origUpdate(id, patch);
    };
    const navIdle = await ctrl.handleRpc("tabs.navigate", { tabId: 40, url: "https://idle.test/", waitUntil: "networkidle", timeoutMs: 500 });
    assert.equal(navIdle.url, "https://idle.test/1");
    assert.equal(sawNetIdle, true);

    // maybeWaitNetworkIdle rethrows disconnected / refused
    browser.tabs.sendMessage = async () => { throw { code: "refused", message: "revoked" }; };
    browser.tabs.update = async (id, patch) => {
      scheduleNav(browser, id, { url: "https://revoked.test/", title: "R" });
      return origUpdate(id, patch);
    };
    await assert.rejects(
      () => ctrl.handleRpc("tabs.navigate", { tabId: 40, url: "https://revoked.test/", waitUntil: "networkidle", timeoutMs: 500 }),
      (e) => e.code === "refused",
    );

    // traverseStep throws not_found when tabs.get returns null after goBack
    browser.tabs.goBack = async () => {};
    const origGet = browser.tabs.get.bind(browser.tabs);
    let getCount = 0;
    browser.tabs.get = async (id) => {
      getCount++;
      if (id === 40 && getCount >= 2) throw new Error("No tab");
      return origGet(id);
    };
    await assert.rejects(
      () => ctrl.handleRpc("tabs.history", { tabId: 40, delta: -1, waitUntil: "load", timeoutMs: 500 }),
      (e) => e.code === "not_found",
    );
    browser.tabs.get = origGet;

    // revokeTab deletes buffered captureEntries
    net.enableCaptureLease(40);
    const beforeReq = [...browser.webRequest.onBeforeRequest.listeners][0];
    beforeReq({ tabId: 40, requestId: "rq-1", url: "https://revoked.test/a", method: "GET", type: "fetch" });
    assert.equal(net.getCaptureEntries(40).length, 1);
    net.revokeTab(40, false);
    assert.equal(net.getCaptureEntries(40).length, 0);

    // frame.rpc and frame.evalMain reject invalid frameId values (including null) with "protocol"
    net.grantTab(40, "created");
    for (const badFrameId of ["1", -1, 1.5, true, null]) {
      await assert.rejects(
        () => ctrl.handleRpc("frame.rpc", { tabId: 40, frameId: badFrameId, action: "ping" }),
        (e) => e.code === "protocol" && /frameId/i.test(e.message),
      );
      await assert.rejects(
        () => ctrl.handleRpc("frame.evalMain", { tabId: 40, frameId: badFrameId, expression: "1" }),
        (e) => e.code === "protocol" && /frameId/i.test(e.message),
      );
    }

    await assert.rejects(() => ctrl.handleRpc("tabs.frames", { tabId: 40 }), (e) => e.code === "unsupported");
    await assert.rejects(() => ctrl.handleRpc("tabs.focus", { tabId: 40 }), (e) => e.code === "unsupported");
  });
});
