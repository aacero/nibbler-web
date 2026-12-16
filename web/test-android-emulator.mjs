#!/usr/bin/env node
/**
 * Opt-in Android Emulator E2E smoke test for nibbler-web.
 *
 * Drives real Android Chrome inside an AVD via ADB + Chrome DevTools Protocol
 * (zero extra npm dependencies; requires Node >= 22, adb, and an Android AVD).
 *
 * Usage:
 *   node ./web/test-android-emulator.mjs [--avd <name>] [--port 18784] [--screenshots <dir>]
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "server.mjs");

function parseArgs(argv) {
  const opts = {
    avd: process.env.ANDROID_AVD || "",
    port: Number(process.env.NIBBLER_TEST_PORT || 18784),
    cdpPort: Number(process.env.ANDROID_CDP_PORT || 19224),
    url: process.env.NIBBLER_TEST_URL || "",
    screenshotsDir: process.env.ANDROID_SCREENSHOTS_DIR || "",
    headless: process.env.ANDROID_HEADLESS !== "0",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--avd" && argv[i + 1]) opts.avd = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === "--cdp-port" && argv[i + 1]) opts.cdpPort = Number(argv[++i]);
    else if (a === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (a === "--screenshots" && argv[i + 1]) opts.screenshotsDir = argv[++i];
    else if (a === "--gui") opts.headless = false;
    else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node web/test-android-emulator.mjs [--avd <name>] [--port 18784] [--cdp-port 19224] [--url <url>] [--screenshots <dir>] [--gui]",
      );
      process.exit(0);
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findAdb() {
  const candidates = [
    process.env.ADB_BIN,
    path.join(process.env.ANDROID_HOME || "", "platform-tools", "adb"),
    path.join(process.env.ANDROID_SDK_ROOT || "", "platform-tools", "adb"),
    path.join(os.homedir(), "Android", "Sdk", "platform-tools", "adb"),
    "adb",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["version"], { stdio: "ignore" });
      return bin;
    } catch {
      // try next
    }
  }
  throw new Error("adb not found. Install Android platform-tools or set ADB_BIN.");
}

function findEmulatorBin() {
  const candidates = [
    process.env.ANDROID_EMULATOR_BIN,
    path.join(process.env.ANDROID_HOME || "", "emulator", "emulator"),
    path.join(process.env.ANDROID_SDK_ROOT || "", "emulator", "emulator"),
    path.join(os.homedir(), "Android", "Sdk", "emulator", "emulator"),
    "emulator",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      if (bin === "emulator" || fs.existsSync(bin)) {
        execFileSync(bin, ["-version"], { stdio: "ignore" });
        return bin;
      }
    } catch {
      // try next
    }
  }
  throw new Error("Android emulator binary not found. Set ANDROID_HOME or ANDROID_EMULATOR_BIN.");
}

function adb(adbBin, args, opts = {}) {
  return execFileSync(adbBin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  }).trim();
}

function listOnlineDevices(adbBin) {
  const out = adb(adbBin, ["devices"]);
  return out
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === "device")
    .map((parts) => parts[0]);
}

async function waitForBoot(adbBin, serial, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const val = adb(adbBin, ["-s", serial, "shell", "getprop", "sys.boot_completed"]);
      if (val === "1") return;
    } catch {
      // device still booting
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for Android device ${serial} to boot`);
}

async function ensureEmulator(adbBin, opts) {
  const existing = listOnlineDevices(adbBin);
  if (existing.length > 0) {
    const serial = existing[0];
    await waitForBoot(adbBin, serial);
    console.log(`[android-test] Reusing connected device ${serial}`);
    return { serial, child: null };
  }

  const emuBin = findEmulatorBin();
  let avd = opts.avd;
  if (!avd) {
    const avds = execFileSync(emuBin, ["-list-avds"], { encoding: "utf8" })
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (avds.length === 0) {
      throw new Error("No Android Virtual Devices configured. Create an AVD first.");
    }
    avd = avds[0];
  }

  console.log(`[android-test] Booting AVD ${avd} (${opts.headless ? "headless" : "gui"})...`);
  const args = ["-avd", avd, "-no-boot-anim", "-no-snapshot-save"];
  if (opts.headless) args.push("-no-window", "-no-audio");
  const env = { ...process.env };
  if (!opts.headless && !env.QT_QPA_PLATFORM) env.QT_QPA_PLATFORM = "xcb";
  const child = spawn(emuBin, args, { stdio: "ignore", env });

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Emulator exited prematurely with code ${child.exitCode}`);
    }
    const devs = listOnlineDevices(adbBin);
    if (devs.length > 0) {
      const serial = devs[0];
      await waitForBoot(adbBin, serial);
      console.log(`[android-test] AVD ${avd} booted on ${serial}`);
      return { serial, child };
    }
    await sleep(1000);
  }
  child.kill("SIGTERM");
  throw new Error(`Timed out waiting for AVD ${avd} to appear in adb devices`);
}

async function startWebServer(port) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibbler-android-test-"));
  const child = spawn(
    process.execPath,
    [SERVER_PATH, "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`nibbler-web exited prematurely with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(healthUrl);
      if (res.ok) return { child, dataDir };
    } catch {
      // wait for listen
    }
    await sleep(200);
  }
  child.kill("SIGTERM");
  throw new Error(`Timed out waiting for nibbler-web on ${healthUrl}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (err) => reject(err));
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`CDP error: ${JSON.stringify(msg.error)}`));
          else res(msg.result);
        }
      });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForCondition(fn, description, timeoutMs = 15_000, pollMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(pollMs);
  }
  throw new Error(
    `Timed out waiting for: ${description}${lastErr ? ` (${lastErr.message})` : ""}`,
  );
}

async function connectChromeTab(adbBin, serial, cdpPort, targetUrl) {
  adb(adbBin, [
    "-s",
    serial,
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.VIEW",
    "-d",
    targetUrl,
    "com.android.chrome",
  ]);
  await sleep(1500);
  adb(adbBin, ["-s", serial, "forward", `tcp:${cdpPort}`, "localabstract:chrome_devtools_remote"]);

  const target = await waitForCondition(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    if (!res.ok) return null;
    const pages = await res.json();
    return (
      pages.find((p) => p.type === "page" && p.url?.startsWith(targetUrl)) ||
      pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)
    );
  }, "Android Chrome DevTools page target");

  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  if (!target.url?.startsWith(targetUrl)) {
    await cdp.send("Page.navigate", { url: targetUrl });
  }
  return cdp;
}

async function captureScreenshot(cdp, adbBin, serial, dir, name) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await sleep(250);
  if (cdp) {
    try {
      const res = await cdp.send("Page.captureScreenshot", { format: "png" });
      if (res?.data) {
        fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(res.data, "base64"));
        return;
      }
    } catch {
      // fall back to adb screencap below
    }
  }
  const png = execFileSync(adbBin, ["-s", serial, "exec-out", "screencap", "-p"]);
  fs.writeFileSync(path.join(dir, `${name}.png`), png);
}

function setDisplay(adbBin, serial, { size, density, rotation }) {
  if (size) adb(adbBin, ["-s", serial, "shell", "wm", "size", size]);
  else adb(adbBin, ["-s", serial, "shell", "wm", "size", "reset"]);
  if (density) adb(adbBin, ["-s", serial, "shell", "wm", "density", String(density)]);
  else adb(adbBin, ["-s", serial, "shell", "wm", "density", "reset"]);
  adb(adbBin, ["-s", serial, "shell", "settings", "put", "system", "accelerometer_rotation", "0"]);
  adb(adbBin, ["-s", serial, "shell", "settings", "put", "system", "user_rotation", String(rotation)]);
}

async function runTests(opts) {
  const adbBin = findAdb();
  let server = null;
  let emu = null;
  let cdp = null;
  const failures = [];

  const runCase = async (name, fn) => {
    try {
      await fn();
      console.log(`  PASS  ${name}`);
    } catch (err) {
      console.error(`  FAIL  ${name}\n        ${err.message}`);
      failures.push({ name, err });
      if (emu && opts.screenshotsDir) {
        try {
          await captureScreenshot(
            cdp,
            adbBin,
            emu.serial,
            opts.screenshotsDir,
            `fail-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
          );
        } catch {
          // ignore
        }
      }
    }
  };

  try {
    if (!opts.url) {
      server = await startWebServer(opts.port);
    }
    const targetUrl = opts.url || `http://127.0.0.1:${opts.port}`;
    emu = await ensureEmulator(adbBin, opts);
    const { serial } = emu;

    if (!opts.url) {
      adb(adbBin, ["-s", serial, "reverse", `tcp:${opts.port}`, `tcp:${opts.port}`]);
    }

    setDisplay(adbBin, serial, { size: null, density: null, rotation: 0 });
    await sleep(800);

    cdp = await connectChromeTab(adbBin, serial, opts.cdpPort, targetUrl);

    await waitForCondition(
      () =>
        cdp.eval(
          `document.readyState === "complete" && Boolean(document.querySelector("#web-layout-pill")) && Boolean(document.querySelector("#boardsquares"))`,
        ),
      "nibbler-web bootstrap",
    );
    await cdp.eval(`localStorage.clear(); sessionStorage.clear();`);
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(
      () =>
        cdp.eval(
          `Boolean(document.querySelector("#web-layout-pill")) && typeof hub !== "undefined" && Boolean(hub)`,
        ),
      "nibbler-web hub after reload",
    );
    await sleep(500);

    console.log(`[android-test] Running nibbler-web Android Chrome assertions (${targetUrl})`);

    await runCase("Phone portrait: viewport, Auto (tablet) scale, compact bar, Stacked layout & 100dvh fit", async () => {
      const m = await cdp.eval(`(() => {
        const rect = (el) => {
          const r = el?.getBoundingClientRect();
          return r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } : null;
        };
        const board = rect(document.querySelector("#boardsquares"));
        const controls = rect(document.querySelector("#web-touch-controls"));
        const tabbar = rect(document.querySelector("#web-tabbar"));
        const firstTab = rect(document.querySelector(".web-tab-btn"));
        const compactMenu = rect(document.querySelector(".web-menu-compact-trigger"));
        const gridder = rect(document.querySelector("#gridder"));
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          coarse: window.matchMedia("(pointer: coarse)").matches,
          uiScale: document.documentElement.dataset.uiScale,
          layout: document.documentElement.dataset.webLayout,
          compactBar: document.documentElement.dataset.webCompactBar,
          board,
          controls,
          tabbar,
          tabHeight: firstTab ? firstTab.height : 0,
          compactMenuWidth: compactMenu ? compactMenu.width : 0,
          gridderBottom: gridder ? gridder.bottom : 0,
        };
      })()`);

      assert.ok(m.innerWidth > 300 && m.innerWidth < 500, `expected phone CSS width 300..500, got ${m.innerWidth}`);
      assert.equal(m.coarse, true, "expected (pointer: coarse) on Android emulator");
      assert.equal(m.uiScale, "tablet", `expected Auto -> tablet scale, got ${m.uiScale}`);
      assert.equal(m.layout, "stacked", `expected Auto -> stacked on portrait phone, got ${m.layout}`);
      assert.equal(m.compactBar, "true", "expected compact menubar on portrait phone");
      assert.ok(m.compactMenuWidth > 20, "expected ☰ Menu button visible on portrait phone");
      assert.ok(m.scrollWidth <= m.innerWidth + 2, `horizontal overflow: ${m.scrollWidth} > ${m.innerWidth}`);
      assert.ok(m.board.width <= m.innerWidth, `board width ${m.board.width} exceeded viewport ${m.innerWidth}`);
      assert.ok(m.board.bottom <= m.tabbar.top + 4, "expected board stacked above tabbar");
      assert.ok(m.tabHeight >= 42, `expected touch tab height >= 42px, got ${m.tabHeight}`);
      assert.ok(m.gridderBottom <= m.innerHeight + 2, `#gridder clipped off bottom (${m.gridderBottom} > ${m.innerHeight})`);
      await captureScreenshot(cdp, adbBin, serial, opts.screenshotsDir, "01-nibbler-phone-portrait");
    });

    await runCase("Phone landscape: Auto switches to 2-column Board + Tabs", async () => {
      setDisplay(adbBin, serial, { size: null, density: null, rotation: 1 });
      const m = await waitForCondition(
        () =>
          cdp.eval(`(() => {
            const rect = (el) => {
              const r = el?.getBoundingClientRect();
              return r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } : null;
            };
            if (window.innerWidth <= window.innerHeight) return null;
            if (document.documentElement.dataset.webLayout !== "tabbed") return null;
            return {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              layout: document.documentElement.dataset.webLayout,
              board: rect(document.querySelector("#boardsquares")),
              tabbar: rect(document.querySelector("#web-tabbar")),
            };
          })()`),
        "Board + Tabs layout on landscape phone",
      );

      assert.equal(m.layout, "tabbed");
      assert.ok(m.board.right <= m.tabbar.left + 12, "expected board left of tabbar in landscape");
      await captureScreenshot(cdp, adbBin, serial, opts.screenshotsDir, "02-nibbler-phone-landscape");
    });

    await runCase("Tablet landscape (1280x800 CSS): Auto Board + Tabs, single-row tabs & zero overflow", async () => {
      setDisplay(adbBin, serial, { size: "1600x2560", density: 320, rotation: 1 });
      const m = await waitForCondition(
        () =>
          cdp.eval(`(() => {
            const rect = (el) => {
              const r = el?.getBoundingClientRect();
              return r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } : null;
            };
            if (window.innerWidth < 1100) return null;
            const board = rect(document.querySelector("#boardsquares"));
            const tabbar = rect(document.querySelector("#web-tabbar"));
            const tabs = [...document.querySelectorAll(".web-tab-btn")].map((t) => ({
              text: t.textContent?.trim(),
              rect: rect(t),
            }));
            if (!board || !tabbar || tabs.length < 3) return null;
            return {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              scrollWidth: document.documentElement.scrollWidth,
              layout: document.documentElement.dataset.webLayout,
              uiScale: document.documentElement.dataset.uiScale,
              board,
              tabbar,
              tabs,
            };
          })()`),
        "Tablet landscape 1280x800 Board + Tabs layout",
      );

      assert.equal(m.layout, "tabbed");
      assert.equal(m.uiScale, "tablet");
      assert.ok(m.board.right <= m.tabbar.left + 12, "expected board left of tabbar");
      assert.ok(m.scrollWidth <= m.innerWidth + 2, `horizontal overflow: ${m.scrollWidth} > ${m.innerWidth}`);
      const firstTop = m.tabs[0].rect.top;
      for (const tab of m.tabs) {
        assert.ok(Math.abs(tab.rect.top - firstTop) <= 2, `tab "${tab.text}" wrapped`);
        assert.ok(tab.rect.height >= 42, `tab "${tab.text}" height ${tab.rect.height} < 42px`);
      }
      await captureScreenshot(cdp, adbBin, serial, opts.screenshotsDir, "03-nibbler-tablet-landscape");
    });

    await runCase("Layout popover, UI Scale switching (Large -> Normal -> Auto), and right-column tabs", async () => {
      await cdp.eval(`document.querySelector("#web-layout-pill")?.click()`);
      const popText = await waitForCondition(
        () => cdp.eval(`document.querySelector("#web-layout-popover")?.innerText || null`),
        "Workbench Layout popover open",
      );
      assert.ok(popText.includes("UI Size & Touch Targets"), "missing UI Size section");
      assert.ok(popText.includes("Auto (Tablet)"), "missing Auto (Tablet) status");
      await captureScreenshot(cdp, adbBin, serial, opts.screenshotsDir, "04-nibbler-layout-popover");

      for (const [label, expected] of [
        ["Large", "large"],
        ["Normal", "normal"],
        ["Auto", "tablet"],
      ]) {
        await cdp.eval(`(() => {
          const btn = [...document.querySelectorAll('#web-layout-popover [role="radio"]')].find(
            (b) => b.textContent?.trim() === ${JSON.stringify(label)}
          );
          btn?.click();
        })()`);
        const scale = await waitForCondition(
          () =>
            cdp.eval(
              `document.documentElement.dataset.uiScale === ${JSON.stringify(expected)} ? document.documentElement.dataset.uiScale : null`,
            ),
          `data-ui-scale=${expected}`,
        );
        assert.equal(scale, expected);
      }

      // Close popover
      await cdp.eval(`document.querySelector("#web-layout-pill")?.click()`);

      // Switch right-column tabs (Moves -> FEN -> Analysis)
      for (const [tabId, selector] of [
        ["moves", "#movelist"],
        ["fen", "#fenbox"],
        ["analysis", "#rightgridder"],
      ]) {
        await cdp.eval(`document.querySelector('.web-tab-btn[data-tab="${tabId}"]')?.click()`);
        const visible = await waitForCondition(
          () =>
            cdp.eval(`(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return false;
              const r = el.getBoundingClientRect();
              return r.width > 50 && r.height > 20;
            })()`),
          `panel ${selector} visible for tab ${tabId}`,
        );
        assert.equal(visible, true);
      }
      await captureScreenshot(cdp, adbBin, serial, opts.screenshotsDir, "05-nibbler-tablet-analysis");
    });
  } finally {
    cdp?.close();
    if (emu) {
      try {
        setDisplay(adbBin, emu.serial, { size: null, density: null, rotation: 0 });
      } catch {
        // ignore
      }
      try {
        adb(adbBin, ["-s", emu.serial, "forward", "--remove", `tcp:${opts.cdpPort}`]);
      } catch {
        // ignore
      }
      if (!opts.url) {
        try {
          adb(adbBin, ["-s", emu.serial, "reverse", "--remove", `tcp:${opts.port}`]);
        } catch {
          // ignore
        }
      }
      if (emu.child) {
        try {
          adb(adbBin, ["-s", emu.serial, "emu", "kill"]);
        } catch {
          emu.child.kill("SIGTERM");
        }
      }
    }
    if (server) {
      server.child.kill("SIGTERM");
      fs.rmSync(server.dataDir, { recursive: true, force: true });
    }
  }

  if (failures.length > 0) {
    console.error(`\n[android-test] ${failures.length} test(s) failed.`);
    process.exit(1);
  }
  console.log("\n[android-test] All nibbler-web Android emulator assertions passed!");
}

runTests(parseArgs(process.argv.slice(2))).catch((err) => {
  console.error("[android-test] Fatal:", err.message || err);
  process.exit(1);
});
