import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PACKAGED_HANDLERS } from "../../safari-ext/src/helpers/packaged.mjs";
import { ALLOWED_EVENTS, DEFAULT_POLL_TIMEOUT_MS, HELPERS_VERSION, PACKAGED_SCRIPTS, RPC_METHODS } from "../../safari-ext/src/shared/protocol.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "..");
const extSrc = path.join(root, "safari-ext");

const STATIC_FILES = [
  "manifest.json",
  "popup.html",
  "options.html",
  "ui.css",
  ...[16, 32, 48, 128].map((size) => `icons/icon-${size}.png`),
];

describe("manifest and build bundle", () => {
  let dist;

  before(async () => {
    dist = await mkdtemp(path.join(os.tmpdir(), "safari-browse-ext-test-"));
    await mkdir(path.join(dist, "icons"), { recursive: true });
    execFileSync(
      "esbuild",
      [
        "content-bundle=safari-ext/src/content/main.mjs",
        "background-bundle=safari-ext/src/background/main.mjs",
        "ui-bundle=safari-ext/src/ui/ui.mjs",
        "--bundle",
        "--format=iife",
        "--target=safari17",
        `--outdir=${dist}`,
      ],
      { cwd: root },
    );
    await Promise.all(
      STATIC_FILES.map((file) => cp(path.join(extSrc, file), path.join(dist, file))),
    );
  });

  after(async () => {
    if (dist) await rm(dist, { recursive: true, force: true });
  });

  it("writes a valid MV2 manifest with required permissions and scripts", async () => {
    const manifest = JSON.parse(await readFile(path.join(dist, "manifest.json"), "utf8"));
    assert.equal(manifest.manifest_version, 2);
    assert.equal(manifest.background?.persistent, true);
    assert.deepEqual(manifest.background?.scripts, ["background-bundle.js"]);

    for (const perm of [
      "tabs",
      "storage",
      "webNavigation",
      "webRequest",
      "scripting",
      "alarms",
      "nativeMessaging",
      "http://*/*",
      "https://*/*",
    ]) {
      assert.ok(manifest.permissions.includes(perm), `missing permission ${perm}`);
    }

    assert.equal(manifest.content_scripts?.length, 1);
    const cs = manifest.content_scripts[0];
    assert.deepEqual(cs.js, ["content-bundle.js"]);
    assert.equal(cs.run_at, "document_start");
    assert.equal(cs.all_frames, true);
    assert.ok(manifest.browser_action?.default_popup);
    assert.ok(manifest.options_ui?.page);
    for (const size of ["16", "32", "48", "128"]) {
      assert.equal(manifest.icons[size], `icons/icon-${size}.png`);
      const st = await stat(path.join(dist, manifest.icons[size]));
      assert.ok(st.size > 0, `icon-${size}.png is empty`);
      const png = await readFile(path.join(dist, manifest.icons[size]));
      assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    }
  });

  it("inlines protocol.json, helpers, and packaged scripts into a single compact content-bundle.js", async () => {
    const protocolJson = JSON.parse(await readFile(path.join(root, "protocol.json"), "utf8"));
    assert.equal(HELPERS_VERSION, protocolJson.helpersVersion);
    assert.equal(DEFAULT_POLL_TIMEOUT_MS, protocolJson.defaultPollTimeoutMs);
    assert.deepEqual(PACKAGED_SCRIPTS, protocolJson.packagedScripts);
    assert.deepEqual([...ALLOWED_EVENTS], protocolJson.allowedEvents);
    assert.deepEqual([...RPC_METHODS], protocolJson.rpcMethods);
    assert.deepEqual(Object.keys(PACKAGED_HANDLERS).sort(), [...PACKAGED_SCRIPTS].sort());

    const jsFiles = (await readdir(dist)).filter((f) => f.endsWith(".js")).sort();
    assert.deepEqual(jsFiles, ["background-bundle.js", "content-bundle.js", "ui-bundle.js"]);
    const bundle = await readFile(path.join(dist, "content-bundle.js"), "utf8");
    const bytes = Buffer.byteLength(bundle, "utf8");
    assert.ok(bytes < 200 * 1024, `content-bundle.js too large: ${bytes} bytes`);
    assert.match(bundle, new RegExp(`["']?helpersVersion["']?:\\s*"${HELPERS_VERSION}"`));
    for (const name of PACKAGED_SCRIPTS) {
      assert.match(bundle, new RegExp(`"${name}":|\\b${name}:`), `missing packaged script ${name}`);
    }
  });

  it("emits classic IIFE bundles with no raw ES module import/export statements or Promise.withResolvers", async () => {
    for (const name of ["content-bundle.js", "background-bundle.js", "ui-bundle.js"]) {
      const code = await readFile(path.join(dist, name), "utf8");
      assert.match(code, /\(\(\) => \{/);
      assert.doesNotMatch(code, /^\s*import\s+/m, `${name} leaked ES import`);
      assert.doesNotMatch(code, /^\s*export\s+(async\s+)?(function|const|let)\b/m, `${name} leaked ES export`);
      assert.doesNotMatch(code, /\bwithResolvers\b/, `${name} must not use Promise.withResolvers (unsupported on Safari 17.0-17.3)`);
    }
  });

  it("includes popup.html, options.html, and ui.css referencing ui-bundle.js", async () => {
    const popup = await readFile(path.join(dist, "popup.html"), "utf8");
    const options = await readFile(path.join(dist, "options.html"), "utf8");
    const css = await readFile(path.join(dist, "ui.css"), "utf8");
    assert.match(popup, /src="ui-bundle\.js"/);
    assert.match(popup, /id="profile-select"/);
    assert.match(popup, /id="lend-btn"/);
    assert.match(popup, /id="allow-capture-toggle"/);
    assert.match(options, /src="ui-bundle\.js"/);
    assert.match(options, /id="diagnostics"/);
    assert.match(options, /id="profile-name-input"/);
    assert.ok(css.length > 500);
    assert.match(css, /html:has\(body\.popup\)\s*\{[^}]*max-width:\s*320px/s);
    assert.match(css, /body\.popup\s*\{[^}]*overflow-x:\s*hidden/s);
    assert.match(css, /\.hero-tab-meta\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1/s);
  });
});
