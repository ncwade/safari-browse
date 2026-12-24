import AppKit
import Foundation
import WebKit

// Real macOS WKWebView smoke test for dist-safari/extension/content-bundle.js.
// Exercises the production actions.mjs handlers, ARIA/selector helpers, and packaged scripts.

final class SmokeRunner: NSObject, WKNavigationDelegate {
    let webView: WKWebView
    let done = DispatchSemaphore(value: 0)
    var loadError: Error?

    override init() {
        let config = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        let extDir = root.appendingPathComponent("dist-safari/extension")

        let contentSrc = try! String(contentsOf: extDir.appendingPathComponent("content-bundle.js"), encoding: .utf8)
        contentController.addUserScript(WKUserScript(source: contentSrc, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        config.userContentController = contentController

        self.webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 700), configuration: config)
        super.init()
        self.webView.navigationDelegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        done.signal()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadError = error
        done.signal()
    }

    func waitForLoad() {
        let target = Date(timeIntervalSinceNow: 10)
        while done.wait(timeout: .now()) == .timedOut {
            if Date() > target {
                fputs("FAIL: WKWebView load timed out\n", stderr)
                exit(1)
            }
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))
        }
        if let err = loadError {
            fputs("FAIL: WKWebView load error: \(err)\n", stderr)
            exit(1)
        }
    }

    func evalAsync(_ js: String) -> Any? {
        let sem = DispatchSemaphore(value: 0)
        var out: Any?
        var outErr: Error?
        webView.callAsyncJavaScript(
            js,
            arguments: [:],
            in: nil,
            in: .page
        ) { result in
            switch result {
            case .success(let val): out = val
            case .failure(let err): outErr = err
            }
            sem.signal()
        }
        let target = Date(timeIntervalSinceNow: 10)
        while sem.wait(timeout: .now()) == .timedOut {
            if Date() > target {
                fputs("FAIL: JS evaluation timed out\n", stderr)
                exit(1)
            }
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))
        }
        if let err = outErr {
            fputs("FAIL: JS error: \(err)\n", stderr)
            exit(1)
        }
        return out
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let html = """
<!doctype html>
<html>
<head><meta charset="utf-8"><title>WebKit Smoke</title></head>
<body>
  <h1>Safari Browse Smoke</h1>
  <a id="doclink" href="https://example.test/docs">Docs</a>
  <form id="f">
    <label for="name">Name</label>
    <input id="name" type="text" placeholder="Your name">
    <label for="email">Email</label>
    <input id="email" type="email" placeholder="you@example.com">
    <label for="locked">Locked</label>
    <input id="locked" type="text" disabled value="nope">
    <label for="color">Color</label>
    <select id="color">
      <option value="red">Red</option>
      <option value="blue">Blue</option>
    </select>
    <label for="file">Upload</label>
    <input id="file" type="file">
    <button id="go" type="button">Submit</button>
  </form>
  <div id="hover-box" style="width:120px;height:36px;background:#ddd">Hover me</div>
  <div id="drag-src" draggable="true" style="width:100px;height:36px;background:#9cf">Drag me</div>
  <div id="drag-dst" style="width:140px;height:48px;background:#cfc">Drop zone</div>
  <div id="shadow-host"></div>
  <div id="tall" style="height:2400px"></div>
  <script>
    window.__events = { clicks: 0, hovers: 0, dropped: false, keys: [], files: [] };
    document.getElementById("go").addEventListener("click", () => { window.__events.clicks++; });
    document.getElementById("hover-box").addEventListener("mouseover", () => { window.__events.hovers++; });
    document.getElementById("name").addEventListener("keydown", (e) => { window.__events.keys.push(e.key); });
    const dst = document.getElementById("drag-dst");
    dst.addEventListener("dragover", (e) => { e.preventDefault(); });
    dst.addEventListener("drop", () => { window.__events.dropped = true; });
    document.getElementById("file").addEventListener("change", (e) => {
      window.__events.files = Array.from(e.target.files || []).map(f => ({ name: f.name, size: f.size, type: f.type }));
    });
    const host = document.getElementById("shadow-host");
    const sr = host.attachShadow({ mode: "open" });
    const sb = document.createElement("button");
    sb.id = "shadow-btn";
    sb.textContent = "Shadow Click";
    sb.addEventListener("click", () => { window.__events.shadowClicks = (window.__events.shadowClicks || 0) + 1; });
    sr.appendChild(sb);
  </script>
</body>
</html>
"""

let runner = SmokeRunner()
runner.webView.loadHTMLString(html, baseURL: URL(string: "https://example.test/smoke"))
runner.waitForLoad()

let smokeScript = #"""
const d = globalThis.__browseSafariCreateDispatcher();
const results = {};

// 1. Batched snapshotCapture (settle + includeUrls + Shadow DOM)
const snap = await d.dispatch("snapshotCapture", { settle: true, includeUrls: true, settings: { depth: 8, maxCandidates: 100 } });
if (!snap || snap.kind !== "snapshotCapture") throw new Error("snapshotCapture bad kind");
if (!snap.installedHelpers) throw new Error("snapshotCapture did not install helpers");
if (!snap.ariaYaml || !snap.ariaYaml.includes("Submit")) throw new Error("ariaYaml missing Submit: " + snap.ariaYaml);
if (!snap.ariaYaml.includes("Shadow Click")) throw new Error("ariaYaml missing Shadow Click: " + snap.ariaYaml);
if (!snap.ariaYaml.includes("url=https://example.test/docs")) throw new Error("ariaYaml missing includeUrls: " + snap.ariaYaml);
if (!snap.refsRemembered || snap.refsRemembered < 1) throw new Error("snapshotCapture did not remember ARIA refs");
const hasCaptureRef = (snap.capture?.entries || []).some(e => typeof e.ref === "string" && e.ref.length > 0);
if (!hasCaptureRef) throw new Error("capture.entries[].ref missing on first snapshot");

// 2. click by ref and inside Shadow DOM
const btnRef = snap.refs.find(r => r.role === "button" && r.name === "Submit");
if (!btnRef) throw new Error("missing button ref in snapshot");
const clickRes = await d.dispatch("click", { ref: btnRef.id });
if (!clickRes.clicked || window.__events.clicks !== 1) throw new Error("click failed: " + JSON.stringify(clickRes));

const shadowRef = snap.refs.find(r => r.role === "button" && r.name === "Shadow Click");
if (!shadowRef) throw new Error("missing shadow button ref");
await d.dispatch("click", { ref: shadowRef.id });
if (window.__events.shadowClicks !== 1) throw new Error("shadow button click failed");
results.click = { clicks: window.__events.clicks, shadowClicks: window.__events.shadowClicks };

// Verify maxNodes truncation clears stale refs from the closure refElements Map
const truncSnap = await d.dispatch("snapshotCapture", { maxNodes: 2 });
if (!truncSnap.truncated) throw new Error("expected maxNodes: 2 to set truncated: true");
let staleCleared = false;
try {
  await d.dispatch("click", { ref: btnRef.id });
} catch (err) {
  staleCleared = err && err.__sbxCode === "stale";
}
if (!staleCleared) throw new Error("expected stale ref " + btnRef.id + " to be cleared after new snapshot");
results.snapshot = { refsRemembered: snap.refsRemembered, hasCaptureRef, truncatedWorks: true, includeUrlsWorks: true, staleCleared };

// 3. fill (overwrite, clear: false append, disabled refusal)
await d.dispatch("fill", { selector: "#name", value: "Alice" });
if (document.getElementById("name").value !== "Alice") throw new Error("fill overwrite failed");
await d.dispatch("fill", { selector: "#name", value: " Smith", clear: false });
if (document.getElementById("name").value !== "Alice Smith") throw new Error("fill append failed: " + document.getElementById("name").value);
let disabledRejected = false;
try {
  await d.dispatch("fill", { selector: "#locked", value: "x" });
} catch (err) {
  disabledRejected = err && err.__sbxCode === "refused";
}
if (!disabledRejected) throw new Error("disabled fill should throw refused");
results.fill = { value: document.getElementById("name").value, disabledRejected };

// 4. type on email input
await d.dispatch("type", { selector: "#email", text: "alice@example.test" });
if (document.getElementById("email").value !== "alice@example.test") throw new Error("type on email failed");
results.type = { email: document.getElementById("email").value };

// 5. press
await d.dispatch("press", { selector: "#name", key: "Enter" });
if (!window.__events.keys.includes("Enter")) throw new Error("press Enter did not fire keydown");
results.press = { keys: window.__events.keys };

// 6. select
await d.dispatch("select", { selector: "#color", value: "blue" });
if (document.getElementById("color").value !== "blue") throw new Error("select failed");
results.select = { value: document.getElementById("color").value };

// 7. hover
await d.dispatch("hover", { selector: "#hover-box" });
if (window.__events.hovers < 1) throw new Error("hover failed");
results.hover = { hovers: window.__events.hovers };

// 8. drag using string from/to selectors
const dragRes = await d.dispatch("drag", { from: "#drag-src", to: "#drag-dst" });
if (dragRes.outcome !== "dropped" || !window.__events.dropped) throw new Error("drag failed: " + JSON.stringify(dragRes));
results.drag = dragRes;

// 9. scroll bottom -> top
const bottomRes = await d.dispatch("scroll", { direction: "bottom" });
if (!(bottomRes.scrollY > 0)) throw new Error("scroll bottom did not scroll down: " + JSON.stringify(bottomRes));
const topRes = await d.dispatch("scroll", { direction: "top" });
if (topRes.scrollY !== 0) throw new Error("scroll top did not return to 0: " + JSON.stringify(topRes));
results.scroll = { bottomY: bottomRes.scrollY, topY: topRes.scrollY };

// 10. upload (single ok, multi on non-multiple refused)
let multiRejected = false;
try {
  await d.dispatch("upload", {
    selector: "#file",
    files: [
      { name: "a.txt", mimeType: "text/plain", base64: btoa("a") },
      { name: "b.txt", mimeType: "text/plain", base64: btoa("b") },
    ],
  });
} catch (err) {
  multiRejected = err && err.__sbxCode === "refused";
}
if (!multiRejected) throw new Error("multi-file upload on non-multiple input should throw refused");

const upRes = await d.dispatch("upload", {
  selector: "#file",
  files: [{ name: "hello.txt", mimeType: "text/plain", base64: btoa("hello webkit") }],
});
if (upRes.count !== 1 || window.__events.files.length !== 1 || window.__events.files[0].name !== "hello.txt") {
  throw new Error("upload failed: " + JSON.stringify(upRes));
}
results.upload = { count: upRes.count, multiRejected, domEvents: window.__events.files };

// 11. wait_for
const waitRes = await d.dispatch("wait_for", { selector: "#go", text: "Submit", timeoutMs: 1000 });
if (!waitRes.ok) throw new Error("wait_for failed");
results.waitFor = waitRes;

// 12. Packaged scripts: tab-info, labels, and closed-shadow handoff
const tabInfo = await d.dispatch("packaged", { name: "tab-info", args: [] });
if (!Array.isArray(tabInfo.value) || tabInfo.value[1] !== "WebKit Smoke") {
  throw new Error("tab-info failed: " + JSON.stringify(tabInfo));
}
const labels = await d.dispatch("packaged", { name: "labels", args: [20] });
if (!labels || !labels.value || !Array.isArray(labels.value.labels) || labels.value.labels.length < 3) {
  throw new Error("labels failed: " + JSON.stringify(labels));
}
await d.dispatch("packaged", { name: "handoff-install", args: ["h-smoke", "Check closed shadow", Date.now() - 1000] });
const handoffHost = document.querySelector("[data-sbx-handoff='h-smoke']");
if (!handoffHost || handoffHost.shadowRoot !== null) {
  throw new Error("handoff must use closed Shadow DOM");
}
const handoffOutcome = await d.dispatch("packaged", { name: "handoff-wait", args: ["h-smoke", 50], awaitPromise: true });
if (handoffOutcome.value !== "timeout") {
  throw new Error("expired handoff should settle timeout, got: " + JSON.stringify(handoffOutcome));
}
await d.dispatch("packaged", { name: "handoff-remove", args: ["h-smoke"] });
results.packaged = { tabInfo: tabInfo.value, labelCount: labels.value.labels.length, handoffClosed: true, handoffOutcome: handoffOutcome.value };

return JSON.stringify(results, null, 2);
"""#

guard let json = runner.evalAsync(smokeScript) as? String else {
    fputs("FAIL: smoke test returned non-string result\n", stderr)
    exit(1)
}
print("OK: WKWebView smoke test passed")
print(json)
