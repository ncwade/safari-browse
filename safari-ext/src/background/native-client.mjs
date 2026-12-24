// Native-messaging long-poll client for Safari Browse (`com.ncwade.safari-browse`).
// Speaks the shared newline-JSON wire protocol over `browser.runtime.sendNativeMessage`:
//   - hello -> hello_ok
//   - poll  -> rpc | noop (concurrent RPC dispatch!)
//   - reply -> ack
//   - event -> ack (monotonic u64 seq per profile)
// Applies exponential backoff on `relay_offline` / errors and registers a ~24s `browser.alarms` keepalive.

import {
  ALLOWED_EVENTS,
  BROWSER_NAME,
  DEFAULT_POLL_TIMEOUT_MS,
  HELPERS_VERSION,
  KEEPALIVE_ALARM_NAME,
  KEEPALIVE_PERIOD_MINUTES,
  NATIVE_APP_ID,
  errorMessage,
  getBrowser,
  parseSafariVersion,
  rpcError,
} from "../shared/protocol.mjs";

export function createNativeRelayClient(opts = {}) {
  const resolveBrowser = () => opts.browser ?? getBrowser();
  const appId = opts.appId || NATIVE_APP_ID;
  const pollTimeoutMs =
    typeof opts.pollTimeoutMs === "number" ? opts.pollTimeoutMs : DEFAULT_POLL_TIMEOUT_MS;
  const baseBackoffMs = typeof opts.baseBackoffMs === "number" ? opts.baseBackoffMs : 250;
  const maxBackoffMs = typeof opts.maxBackoffMs === "number" ? opts.maxBackoffMs : 15000;
  const getProfile = typeof opts.getProfile === "function"
    ? opts.getProfile
    : () => ({ id: "default", name: "Safari" });
  const getCapabilities = typeof opts.getCapabilities === "function"
    ? opts.getCapabilities
    : () => ["upload"];
  const onConnectionReset = typeof opts.onConnectionReset === "function"
    ? opts.onConnectionReset
    : () => {};
  const setTimer = typeof opts.setTimeout === "function" ? opts.setTimeout : setTimeout;
  const clearTimer = typeof opts.clearTimeout === "function" ? opts.clearTimeout : clearTimeout;

  let status = "offline"; // offline | connecting | connected
  let browserId = null;
  let browserName = null;
  let lastError = null;
  let connectedAt = null;
  let lastPollAt = null;
  let eventSeq = 0;
  let epoch = 0;
  let backoffMs = baseBackoffMs;
  let backoffTimer = null;
  let running = false;
  let polling = false;
  let rpcHandler = null;
  let inFlightRpcs = 0;
  let reconnectCount = 0;
  const pendingEvents = [];
  let flushingEvents = false;

  async function sendNative(msg) {
    const b = resolveBrowser();
    if (!b || !b.runtime || typeof b.runtime.sendNativeMessage !== "function") {
      throw rpcError("relay_offline", "browser.runtime.sendNativeMessage is unavailable");
    }
    const res = await b.runtime.sendNativeMessage(appId, msg);
    if (res && typeof res === "object" && res.ok === false && res.error) {
      throw rpcError(
        typeof res.error.code === "string" ? res.error.code : "relay_offline",
        typeof res.error.message === "string" ? res.error.message : "native bridge error",
      );
    }
    return res;
  }

  function resetSessionState() {
    pendingEvents.length = 0;
    eventSeq = 0;
    onConnectionReset();
  }

  function scheduleReconnect(reason) {
    if (!running) return;
    const delay = backoffMs;
    backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
    status = "offline";
    lastError = reason || lastError;
    if (backoffTimer) clearTimer(backoffTimer);
    backoffTimer = setTimer(() => {
      backoffTimer = null;
      if (running) void connectAndLoop();
    }, delay);
  }

  function currentErrorInfo(err) {
    if (err && typeof err === "object") {
      const code = typeof err.code === "string" ? err.code : "protocol";
      const message = typeof err.message === "string" ? err.message : String(err);
      return rpcError(code, message);
    }
    return rpcError("protocol", errorMessage(err));
  }

  async function flushEvents(myEpoch) {
    if (flushingEvents || status !== "connected") return;
    flushingEvents = true;
    try {
      while (pendingEvents.length > 0 && status === "connected" && myEpoch === epoch) {
        const item = pendingEvents.shift();
        const profile = getProfile();
        await sendNative({
          type: "event",
          profileId: profile.id,
          seq: item.seq,
          event: item.event,
          params: item.params,
        });
      }
    } catch (err) {
      if (myEpoch === epoch) {
        resetSessionState();
        scheduleReconnect(errorMessage(err));
      }
    } finally {
      flushingEvents = false;
    }
  }

  function emit(event, params = {}) {
    if (!ALLOWED_EVENTS.has(event)) return false;
    eventSeq += 1;
    pendingEvents.push({ seq: eventSeq, event, params });
    if (pendingEvents.length > 500) pendingEvents.shift();
    if (status === "connected") {
      void flushEvents(epoch);
    }
    return true;
  }

  async function handleRpcMessage(msg, myEpoch) {
    const id = typeof msg.id === "string" ? msg.id : "";
    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? msg.params
        : {};
    const profile = getProfile();
    const isCurrent = () => running && myEpoch === epoch && status === "connected";
    inFlightRpcs += 1;
    let replyMsg;
    try {
      if (!rpcHandler) {
        throw rpcError("unsupported", "no RPC handler registered");
      }
      const result = await rpcHandler(method, params, isCurrent);
      replyMsg = {
        type: "reply",
        profileId: profile.id,
        id,
        ok: true,
        result: result === undefined ? null : result,
      };
    } catch (err) {
      replyMsg = {
        type: "reply",
        profileId: profile.id,
        id,
        ok: false,
        error: currentErrorInfo(err),
      };
    } finally {
      inFlightRpcs -= 1;
    }
    if (myEpoch !== epoch) return;
    try {
      await sendNative(replyMsg);
    } catch (err) {
      if (myEpoch === epoch) {
        resetSessionState();
        scheduleReconnect(errorMessage(err));
      }
    }
  }

  async function connectAndLoop() {
    if (!running || polling) return;
    polling = true;
    const myEpoch = ++epoch;
    status = "connecting";
    pendingEvents.length = 0;
    eventSeq = 0;
    const profile = getProfile();
    try {
      const helloRes = await sendNative({
        type: "hello",
        profileId: profile.id,
        profileName: profile.name,
        browser: BROWSER_NAME,
        browserVersion: parseSafariVersion(),
        capabilities: getCapabilities(),
        helpersVersion: HELPERS_VERSION,
      });
      if (!running || myEpoch !== epoch) return;
      if (!helloRes || helloRes.type !== "hello_ok") {
        throw rpcError("protocol", `expected hello_ok, got ${JSON.stringify(helloRes && helloRes.type)}`);
      }
      browserId = typeof helloRes.browserId === "string" ? helloRes.browserId : profile.id;
      browserName = typeof helloRes.browserName === "string" ? helloRes.browserName : profile.name;
      status = "connected";
      lastError = null;
      connectedAt = Date.now();
      backoffMs = baseBackoffMs;
      void flushEvents(myEpoch);

      while (running && myEpoch === epoch && status === "connected") {
        const pollProfileId = getProfile().id;
        const pollRes = await sendNative({
          type: "poll",
          profileId: pollProfileId,
          timeoutMs: pollTimeoutMs,
        });
        lastPollAt = Date.now();
        if (!running || myEpoch !== epoch) {
          if (pollRes && typeof pollRes === "object" && pollRes.type === "rpc") {
            const staleId = typeof pollRes.id === "string" ? pollRes.id : "";
            void sendNative({
              type: "reply",
              profileId: pollProfileId,
              id: staleId,
              ok: false,
              error: rpcError("disconnected", "client reconnecting"),
            }).catch(() => {});
          }
          return;
        }
        if (!pollRes || typeof pollRes !== "object") {
          throw rpcError("protocol", "empty response to poll");
        }
        if (pollRes.type === "noop") {
          continue;
        }
        if (pollRes.type === "rpc") {
          // Concurrent dispatch: never block the poll loop on a slow RPC.
          void handleRpcMessage(pollRes, myEpoch);
          continue;
        }
        throw rpcError("protocol", `unexpected poll response type: ${String(pollRes.type)}`);
      }
    } catch (err) {
      if (myEpoch === epoch) {
        resetSessionState();
        reconnectCount += 1;
        scheduleReconnect(errorMessage(err));
      }
    } finally {
      if (myEpoch === epoch) {
        polling = false;
      }
    }
  }

  function installKeepaliveAlarm() {
    const b = resolveBrowser();
    if (!b || !b.alarms) return;
    try {
      b.alarms.create?.(KEEPALIVE_ALARM_NAME, { periodInMinutes: KEEPALIVE_PERIOD_MINUTES });
      b.alarms.onAlarm?.addListener((alarm) => {
        if (alarm && alarm.name === KEEPALIVE_ALARM_NAME && running && !polling && !backoffTimer) {
          void connectAndLoop();
        }
      });
    } catch {}
  }

  function start(handler) {
    rpcHandler = handler;
    running = true;
    installKeepaliveAlarm();
    void connectAndLoop();
  }

  function stop() {
    running = false;
    epoch += 1;
    polling = false;
    if (backoffTimer) {
      clearTimer(backoffTimer);
      backoffTimer = null;
    }
    status = "offline";
  }

  function reconnect() {
    if (!running) running = true;
    epoch += 1;
    polling = false;
    if (backoffTimer) {
      clearTimer(backoffTimer);
      backoffTimer = null;
    }
    backoffMs = baseBackoffMs;
    resetSessionState();
    void connectAndLoop();
  }

  function getStatus() {
    const profile = getProfile();
    return {
      status,
      connected: status === "connected",
      profileId: profile.id,
      profileName: profile.name,
      browserId,
      browserName,
      lastError,
      connectedAt,
      lastPollAt,
      inFlightRpcs,
      reconnectCount,
      backoffMs,
      eventSeq,
      capabilities: getCapabilities(),
      helpersVersion: HELPERS_VERSION,
    };
  }

  return {
    start,
    stop,
    reconnect,
    emit,
    isConnected: () => status === "connected",
    getStatus,
    getEventSeq: () => eventSeq,
  };
}
