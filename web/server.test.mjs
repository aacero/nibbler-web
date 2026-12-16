import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SecurityGuard, generateSessionToken } from "./security.mjs";
import { PathGuard, PathError } from "./path_guard.mjs";
import { createNibblerWebServer } from "./server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function check(guard, method, rawUrl, headers = {}) {
  const u = new URL(rawUrl, "http://127.0.0.1:8784");
  return guard.checkRequest(method, u.pathname, u.searchParams, headers);
}

test("SecurityGuard blocks DNS rebinding Host and cross-site Origin", () => {
  const token = generateSessionToken();
  const guard = new SecurityGuard({
    host: "127.0.0.1",
    allowedHosts: ["palatka.tail39fd85.ts.net:8784"],
    allowedOrigins: ["https://palatka.tail39fd85.ts.net:8784"],
    authToken: token,
  });

  // Allowed loopback & tailnet hosts
  assert.equal(check(guard, "GET", "/", { host: "127.0.0.1:8784" }).ok, true);
  assert.equal(check(guard, "GET", "/", { host: "palatka.tail39fd85.ts.net:8784" }).ok, true);

  // Evil DNS rebinding host blocked
  const badHost = check(guard, "GET", "/", { host: "evil.example.com:8784" });
  assert.equal(badHost.ok, false);
  assert.equal(badHost.status, 403);

  // Unauthenticated /api/health allowed even without token
  assert.equal(check(guard, "GET", "/api/health", { host: "127.0.0.1:8784" }).ok, true);

  // API requires token
  const noTok = check(guard, "GET", "/api/meta", { host: "127.0.0.1:8784" });
  assert.equal(noTok.ok, false);
  assert.equal(noTok.status, 403);

  assert.equal(
    check(guard, "GET", "/api/meta", {
      host: "127.0.0.1:8784",
      "x-session-token": token,
    }).ok,
    true,
  );

  // Query token only allowed for /api/events and /api/asset
  assert.equal(
    check(guard, "GET", `/api/events?token=${token}`, { host: "127.0.0.1:8784" }).ok,
    true,
  );
  assert.equal(
    check(guard, "GET", `/api/asset?path=/x&token=${token}`, { host: "127.0.0.1:8784" }).ok,
    true,
  );
  assert.equal(
    check(guard, "GET", `/api/meta?token=${token}`, { host: "127.0.0.1:8784" }).ok,
    false,
  );

  // Cross-site Origin rejected
  const badOrigin = check(guard, "POST", "/api/engine/start", {
    host: "127.0.0.1:8784",
    origin: "https://evil.example.com",
    "x-session-token": token,
  });
  assert.equal(badOrigin.ok, false);
  assert.equal(badOrigin.status, 403);

  // Allowed tailnet Origin accepted
  assert.equal(
    check(guard, "POST", "/api/engine/start", {
      host: "palatka.tail39fd85.ts.net:8784",
      origin: "https://palatka.tail39fd85.ts.net:8784",
      "x-session-token": token,
    }).ok,
    true,
  );

  // Fetch Metadata cross-site subresource blocked, top-level navigation allowed
  assert.equal(
    check(guard, "GET", "/api/meta", {
      host: "127.0.0.1:8784",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "cors",
      "x-session-token": token,
    }).ok,
    false,
  );
  assert.equal(
    check(guard, "GET", "/", {
      host: "127.0.0.1:8784",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    }).ok,
    true,
  );
});

test("PathGuard enforces sandbox roots, blocks traversal & symlink escapes, and respects readOnly", () => {
  const root = makeTempDir("nibbler-pg-");
  const dataDir = path.join(root, "data");
  const docsDir = path.join(root, "docs");
  const engineDir = path.join(root, "engines");
  const appSrcDir = path.join(root, "app");
  const outsideDir = path.join(root, "outside");
  for (const d of [dataDir, docsDir, engineDir, appSrcDir, outsideDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const secretFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(secretFile, "top-secret");
  const escapeLink = path.join(docsDir, "escape.txt");
  fs.symlinkSync(secretFile, escapeLink);

  const fakeEngine = path.join(engineDir, "fake-uci");
  fs.writeFileSync(fakeEngine, "#!/bin/sh\necho uciok\n");
  fs.chmodSync(fakeEngine, 0o755);

  const pg = new PathGuard({ dataDir, docsDir, appSrcDir, engineDirs: [engineDir] });

  // Inside dataDir / docsDir allowed
  const cfgPath = pg.validateWrite(path.join(dataDir, "config.json"));
  assert.equal(cfgPath, path.join(fs.realpathSync(dataDir), "config.json"));

  // Traversal outside rejected
  assert.throws(() => pg.validateRead(path.join(docsDir, "..", "outside", "secret.txt")), PathError);
  // Symlink escape rejected
  assert.throws(() => pg.validateRead(escapeLink), PathError);
  // Write to appSrcDir or engineDir rejected
  assert.throws(() => pg.validateWrite(path.join(appSrcDir, "evil.js")), PathError);
  assert.throws(() => pg.validateWrite(path.join(engineDir, "evil")), PathError);

  // Engine validation allows executable in engineDir, rejects outside
  assert.equal(pg.validateEngine(fakeEngine), fs.realpathSync(fakeEngine));
  assert.throws(() => pg.validateEngine("/bin/sh"), PathError);

  // Read-only mode blocks writes
  const ro = new PathGuard({ dataDir, docsDir, appSrcDir, readOnly: true });
  assert.throws(() => ro.validateWrite(path.join(dataDir, "config.json")), PathError);

  fs.rmSync(root, { recursive: true, force: true });
});

test("createNibblerWebServer serves HTML, modules bundle, FS API, and live UCI engine", async () => {
  const root = makeTempDir("nibbler-srv-");
  const dataDir = path.join(root, "data");
  const docsDir = path.join(root, "docs");
  const stockfishPath = path.join(os.homedir(), ".local", "bin", "stockfish");
  const hasStockfish = fs.existsSync(stockfishPath);
  const engineDirs = hasStockfish ? [path.dirname(fs.realpathSync(stockfishPath))] : [];

  const srv = createNibblerWebServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    docsDir,
    engineDirs,
    allowedHosts: [],
    allowedOrigins: [],
    readOnly: false,
  });

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Health check (no token)
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");

    // 2. Index HTML injects token, bootstrap JSON, web assets, CSP
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    assert.match(html, /<meta name="nibbler-web-token" content="[0-9a-f]{64}">/);
    assert.match(html, /<script id="nibbler-bootstrap" type="application\/json">/);
    assert.match(html, /\/web\/shim\.js/);
    assert.match(html, /\/web\/menubar\.js/);
    assert.match(html, /\/web\/eboard\.js/);
    assert.equal(indexRes.headers.get("x-frame-options"), "DENY");
    assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");

    // 3. Modules bundle serves clean JS
    const bundleRes = await fetch(`${baseUrl}/web/modules_bundle.js`);
    assert.equal(bundleRes.status, 200);
    const bundleText = await bundleRes.text();
    assert.match(bundleText, /window\.__NIBBLER_MODULES__/);
    assert.match(bundleText, /config_io/);

    const authHeaders = {
      "X-Session-Token": srv.authToken,
      "Content-Type": "application/json",
    };

    // 4. FS write -> read -> stat -> readdir + sandbox escape rejection
    const testFile = path.join(docsDir, "sample.pgn");
    const writeRes = await fetch(`${baseUrl}/api/fs/write?path=${encodeURIComponent(testFile)}`, {
      method: "POST",
      headers: { "X-Session-Token": srv.authToken },
      body: '[Event "Test"]\n\n1. e4 e5 *\n',
    });
    assert.equal(writeRes.status, 200);

    const readRes = await fetch(`${baseUrl}/api/fs/read?path=${encodeURIComponent(testFile)}`, {
      headers: { "X-Session-Token": srv.authToken },
    });
    assert.equal(readRes.status, 200);
    const readText = await readRes.text();
    assert.match(readText, /1\. e4 e5/);

    const escapeRes = await fetch(`${baseUrl}/api/fs/read?path=${encodeURIComponent("/etc/passwd")}`, {
      headers: { "X-Session-Token": srv.authToken },
    });
    assert.equal(escapeRes.status, 403);

    // 5. Real UCI engine test with Stockfish (if installed)
    if (hasStockfish) {
      const ac = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events?token=${encodeURIComponent(srv.authToken)}`, {
        signal: ac.signal,
      });
      assert.equal(sseRes.status, 200);

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = "";
      let resolveUciOk;
      let resolveBestMove;
      const uciOkPromise = new Promise((r) => { resolveUciOk = r; });
      const bestMovePromise = new Promise((r) => { resolveBestMove = r; });

      const readLoop = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuf += decoder.decode(value, { stream: true });
            const blocks = sseBuf.split("\n\n");
            sseBuf = blocks.pop() || "";
            for (const block of blocks) {
              const eventMatch = block.match(/^event:\s*(.+)$/m);
              const dataMatch = block.match(/^data:\s*(.+)$/m);
              if (!eventMatch || !dataMatch) continue;
              if (eventMatch[1].trim() === "engine-stdout") {
                const payload = JSON.parse(dataMatch[1]);
                if (payload.line === "uciok") resolveUciOk();
                if (payload.line.startsWith("bestmove ")) resolveBestMove(payload.line);
              }
            }
          }
        } catch {
          // Aborted on teardown
        }
      })();

      const startRes = await fetch(`${baseUrl}/api/engine/start`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ path: fs.realpathSync(stockfishPath), args: [] }),
      });
      assert.equal(startRes.status, 200);
      const started = await startRes.json();
      assert.ok(started.id);
      assert.ok(started.pid > 0);

      await fetch(`${baseUrl}/api/engine/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: started.id, line: "uci" }),
      });
      await Promise.race([
        uciOkPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for uciok")), 5000)),
      ]);

      await fetch(`${baseUrl}/api/engine/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: started.id, line: "position startpos" }),
      });
      await fetch(`${baseUrl}/api/engine/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: started.id, line: "go depth 8" }),
      });

      const bestMove = await Promise.race([
        bestMovePromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error("Timed out waiting for bestmove")), 8000)),
      ]);
      assert.match(bestMove, /^bestmove [a-h][1-8][a-h][1-8]/);

      const stopRes = await fetch(`${baseUrl}/api/engine/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: started.id }),
      });
      assert.equal(stopRes.status, 200);

      ac.abort();
      await readLoop;
    }
  } finally {
    srv.shutdown();
    srv.server.closeAllConnections();
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("menubar.js and layout.js only invoke existing hub methods in 95_hub.js", () => {
  const menubar = fs.readFileSync(new URL("./menubar.js", import.meta.url), "utf8");
  const layout = fs.readFileSync(new URL("./layout.js", import.meta.url), "utf8");
  const hubSrc = fs.readFileSync(new URL("../files/src/renderer/95_hub.js", import.meta.url), "utf8");
  const targets = [
    ...new Set(
      [...menubar.matchAll(/callHub(?:AndSave)?\(\s*"([^"]+)"/g), ...layout.matchAll(/callHub\(\s*"([^"]+)"/g)].map(
        (m) => m[1],
      ),
    ),
  ];
  assert.ok(targets.length > 20);
  const missing = targets.filter((fn) => !new RegExp(`\\b${fn}\\s*:\\s*function\\b`).test(hubSrc));
  assert.deepEqual(missing, []);
});

function makeFakeUciEngine(dir) {
  const scriptPath = path.join(dir, "fake_uci.mjs");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = line.trim();
  if (cmd === "uci") {
    console.log("id name FakeUCI");
    console.log("uciok");
  } else if (cmd === "isready") {
    console.log("readyok");
  } else if (cmd.startsWith("go")) {
    console.log("info depth 10 score cp 25 pv e2e4 e7e5");
  } else if (cmd === "stop") {
    console.log("bestmove e2e4");
  } else if (cmd === "quit") {
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

async function waitUntil(fn, timeoutMs = 3000, pollMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

test("renderWebHtml injects viewport, text-scale, and layout.js", async () => {
  const root = makeTempDir("nibbler-html-");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const srv = createNibblerWebServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    docsDir: path.join(root, "docs"),
    engineDirs: [],
    allowedHosts: [],
    allowedOrigins: [],
    authToken: "html-tok",
    noToken: false,
    readOnly: true,
    lifecycle: { reaperIntervalMs: 0 },
  });
  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  try {
    const port = srv.server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1\.0, viewport-fit=cover">/);
    assert.match(html, /<meta name="text-scale" content="scale">/);
    assert.match(html, /<script src="\/web\/layout\.js"><\/script>/);
  } finally {
    srv.shutdown();
    srv.server.closeAllConnections();
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SSE disconnect reaps orphaned UCI engine after orphanGraceMs", async () => {
  const root = makeTempDir("nibbler-orphan-");
  const dataDir = path.join(root, "data");
  const engineDir = path.join(root, "engines");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(engineDir, { recursive: true });
  const fakeEngine = makeFakeUciEngine(engineDir);

  const srv = createNibblerWebServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    docsDir: path.join(root, "docs"),
    engineDirs: [engineDir],
    allowedHosts: [],
    allowedOrigins: [],
    authToken: "orphan-tok",
    noToken: false,
    readOnly: false,
    lifecycle: {
      orphanGraceMs: 80,
      idleProcessTimeoutMs: 60_000,
      maxSearchDurationMs: 60_000,
      reaperIntervalMs: 25,
    },
  });
  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  try {
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = { "X-Session-Token": "orphan-tok", "Content-Type": "application/json" };

    // Connect SSE client
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?token=orphan-tok`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    await reader.read(); // initial ": connected"

    // Start engine and begin search
    const startRes = await fetch(`${baseUrl}/api/engine/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: fs.realpathSync(fakeEngine) }),
    });
    assert.equal(startRes.status, 200);
    const { id } = await startRes.json();
    await fetch(`${baseUrl}/api/engine/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, lines: ["uci", "go infinite"] }),
    });

    // While SSE is connected, engine remains alive past orphanGraceMs
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(srv.engineMgr.engines.size, 1);

    // Abort SSE (simulate tab crash/close without pagehide)
    ac.abort();
    await reader.cancel().catch(() => {});

    const reaped = await waitUntil(() => srv.engineMgr.engines.size === 0, 2000);
    assert.equal(reaped, true, "expected orphaned UCI engine to be reaped after SSE disconnect");
  } finally {
    srv.shutdown();
    srv.server.closeAllConnections();
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("maxSearchDurationMs stops infinite search with engine-timeout and idleProcessTimeoutMs evicts idle engine", async () => {
  const root = makeTempDir("nibbler-timeout-");
  const dataDir = path.join(root, "data");
  const engineDir = path.join(root, "engines");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(engineDir, { recursive: true });
  const fakeEngine = makeFakeUciEngine(engineDir);

  const srv = createNibblerWebServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    docsDir: path.join(root, "docs"),
    engineDirs: [engineDir],
    allowedHosts: [],
    allowedOrigins: [],
    authToken: "timeout-tok",
    noToken: false,
    readOnly: false,
    lifecycle: {
      orphanGraceMs: 60_000,
      idleProcessTimeoutMs: 120,
      maxSearchDurationMs: 100,
      reaperIntervalMs: 25,
    },
  });
  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  try {
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = { "X-Session-Token": "timeout-tok", "Content-Type": "application/json" };

    let sawTimeout = false;
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?token=timeout-tok`, { signal: ac.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const readLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (buf.includes("event: engine-timeout")) {
            sawTimeout = true;
          }
        }
      } catch {
        // aborted on teardown
      }
    })();

    const startRes = await fetch(`${baseUrl}/api/engine/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: fs.realpathSync(fakeEngine) }),
    });
    const { id } = await startRes.json();
    await fetch(`${baseUrl}/api/engine/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, lines: ["uci", "go infinite"] }),
    });

    assert.equal(await waitUntil(() => sawTimeout, 2000), true, "expected engine-timeout SSE event");
    assert.equal(
      await waitUntil(() => srv.engineMgr.engines.size === 0, 2000),
      true,
      "expected idle engine eviction after timeout",
    );

    ac.abort();
    await readLoop;
  } finally {
    srv.shutdown();
    srv.server.closeAllConnections();
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
