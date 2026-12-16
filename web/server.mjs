#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { SecurityGuard, applySecurityHeaders, generateSessionToken } from "./security.mjs";
import { PathGuard, PathError } from "./path_guard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const APP_SRC_DIR = path.join(REPO_ROOT, "files", "src");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".pgn": "application/x-chess-pgn; charset=utf-8",
  ".bin": "application/octet-stream",
};

function printHelp() {
  console.error(`nibbler-web — Electron-to-Web bridge for Nibbler

USAGE:
    node web/server.mjs [OPTIONS]

OPTIONS:
    --host <IP>              Bind address (default: 127.0.0.1)
    --port <PORT>            Bind port (default: 8784)
    --data-dir <DIR>         Sandboxed data dir for config.json, engines.json, scripts
                             (default: ~/.local/share/nibbler-web)
    --docs-dir <DIR>         Writable documents dir for PGNs & Polyglot books
                             (default: <data-dir>/documents)
    --engine-dir <DIR>       Additional read-only dir allowed for UCI engines & weights (repeatable)
    --allowed-host <HOST>    Additional allowed Host header, e.g. palatka.tail39fd85.ts.net:8784 (repeatable)
    --allowed-origin <URL>   Additional allowed Origin header (repeatable)
    --token <TOKEN>          Use a fixed session token instead of generating a random 256-bit token
    --no-token               Disable session token checks (trusted loopback debugging only)
    --read-only              Block all filesystem write operations
    -h, --help               Show this help message`);
}

function defaultDataDir() {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return path.join(xdg, "nibbler-web");
  return path.join(os.homedir(), ".local", "share", "nibbler-web");
}

function parseCli(argv) {
  const cfg = {
    host: "127.0.0.1",
    port: 8784,
    dataDir: defaultDataDir(),
    docsDir: null,
    engineDirs: [],
    allowedHosts: [],
    allowedOrigins: [],
    explicitToken: null,
    noToken: false,
    readOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "-h":
      case "--help":
        printHelp();
        process.exit(0);
        break;
      case "--host":
        cfg.host = nextVal();
        break;
      case "--port": {
        const raw = nextVal();
        const port = Number.parseInt(raw, 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid --port: ${raw}`);
        }
        cfg.port = port;
        break;
      }
      case "--data-dir":
        cfg.dataDir = nextVal();
        break;
      case "--docs-dir":
        cfg.docsDir = nextVal();
        break;
      case "--engine-dir":
        cfg.engineDirs.push(nextVal());
        break;
      case "--allowed-host":
        cfg.allowedHosts.push(nextVal());
        break;
      case "--allowed-origin":
        cfg.allowedOrigins.push(nextVal());
        break;
      case "--token":
        cfg.explicitToken = nextVal();
        break;
      case "--no-token":
        cfg.noToken = true;
        break;
      case "--read-only":
        cfg.readOnly = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  cfg.authToken = cfg.noToken ? "" : (cfg.explicitToken ?? generateSessionToken());
  return cfg;
}

function readBodyBuffer(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new PathError("TOO_LARGE", "Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw new PathError("BAD_JSON", `Invalid JSON body: ${err.message}`);
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof PathError) {
    const status =
      err.code === "OUTSIDE_SANDBOX" || err.code === "READ_ONLY"
        ? 403
        : err.code === "ENOENT"
          ? 404
          : err.code === "TOO_LARGE"
            ? 413
            : 400;
    return sendJson(res, status, { error: err.message, code: err.code });
  }
  const status = err && err.code === "ENOENT" ? 404 : 500;
  return sendJson(res, status, { error: err?.message || String(err) });
}

function htmlEscapeAttr(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function safeJsonForScriptTag(obj) {
  return JSON.stringify(obj).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

function readJsonFileOrNull(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function listFilesInDir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function buildBootstrapPayload(pathGuard) {
  const configPath = path.join(pathGuard.dataDir, "config.json");
  const enginesPath = path.join(pathGuard.dataDir, "engines.json");
  const scriptsDir = path.join(pathGuard.dataDir, "scripts");
  const piecesDir = path.join(pathGuard.appSrcDir, "pieces");

  return {
    version: "2.6.0-web",
    readOnly: pathGuard.readOnly,
    dirs: {
      userData: pathGuard.dataDir,
      docsDir: pathGuard.docsDir,
      appSrcDir: pathGuard.appSrcDir,
      engineDirs: pathGuard.engineDirs,
      piecesDir,
    },
    files: {
      configRaw: readJsonFileOrNull(configPath),
      enginesRaw: readJsonFileOrNull(enginesPath),
      scripts: listFilesInDir(scriptsDir),
      pieces: listFilesInDir(piecesDir),
    },
  };
}

const BUNDLED_MODULES = [
  "empty",
  "debork_json",
  "stringify",
  "background",
  "messages",
  "translations",
  "translate",
  "config_io",
  "engineconfig_io",
  "custom_uci",
];

function buildModulesBundle() {
  const parts = ['"use strict";\nwindow.__NIBBLER_MODULES__ = Object.create(null);'];
  for (const name of BUNDLED_MODULES) {
    const filePath = path.join(APP_SRC_DIR, "modules", `${name}.js`);
    const src = fs.readFileSync(filePath, "utf8");
    parts.push(
      `window.__NIBBLER_MODULES__["./modules/${name}"] = function(exports, require, module, __filename, __dirname) {\n${src}\n};`,
    );
  }
  return parts.join("\n\n");
}

function renderWebHtml(rawHtml, authToken, bootstrap) {
  const csp =
    "default-src 'self'; " +
    "script-src 'self'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; " +
    "connect-src 'self' ws: wss: https://www.chessdb.cn https://explorer.lichess.org";

  let html = rawHtml.replace(
    /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i,
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
  );

  const headInject = [
    `  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">`,
    `  <meta name="text-scale" content="scale">`,
    authToken
      ? `  <meta name="nibbler-web-token" content="${htmlEscapeAttr(authToken)}">`
      : "",
    `  <link rel="stylesheet" type="text/css" href="/web/web.css">`,
    `  <script id="nibbler-bootstrap" type="application/json">${safeJsonForScriptTag(bootstrap)}</script>`,
  ]
    .filter(Boolean)
    .join("\n");

  html = html.replace(/<\/head>/i, `${headInject}\n</head>`);

  const shimInject = [
    `  <div id="web-menubar"></div>`,
    `  <script src="/web/dialog.js"></script>`,
    `  <script src="/web/modules_bundle.js"></script>`,
    `  <script src="/web/shim.js"></script>`,
  ].join("\n");

  html = html.replace(/<script\s+src="renderer\/10_globals\.js"><\/script>/i, `${shimInject}\n\t<script src="renderer/10_globals.js"></script>`);

  const postStartInject = [
    `  <script src="/web/menubar.js"></script>`,
    `  <script src="/web/layout.js"></script>`,
    `  <script src="/web/eboard.js"></script>`,
  ].join("\n");

  html = html.replace(/<\/body>/i, `${postStartInject}\n</body>`);
  return html;
}

class EngineManager {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.engines = new Map();
    this.nextId = 1;
  }

  start(executablePath, args = []) {
    const id = String(this.nextId++);
    const cwd = path.dirname(executablePath);
    const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];

    const child = spawn(executablePath, safeArgs, {
      cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const now = Date.now();
    const entry = {
      id,
      path: executablePath,
      child,
      closed: false,
      searching: false,
      searchStartedMs: null,
      lastActivityMs: now,
    };
    this.engines.set(id, entry);

    const outRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });

    outRl.on("line", (line) => {
      if (line.startsWith("bestmove")) {
        entry.searching = false;
        entry.searchStartedMs = null;
        entry.lastActivityMs = Date.now();
      }
      this.broadcast("engine-stdout", { id, line });
    });
    errRl.on("line", (line) => {
      this.broadcast("engine-stderr", { id, line });
    });

    child.once("error", (err) => {
      this.broadcast("engine-error", { id, error: err.message });
    });
    child.once("exit", (code, signal) => {
      entry.closed = true;
      entry.searching = false;
      entry.searchStartedMs = null;
      outRl.close();
      errRl.close();
      this.engines.delete(id);
      this.broadcast("engine-exit", { id, code, signal });
    });

    return { id, pid: child.pid };
  }

  send(id, line) {
    const entry = this.engines.get(String(id));
    if (!entry || entry.closed || !entry.child.stdin || entry.child.stdin.destroyed) {
      throw new PathError("ENOENT", `Engine ${id} is not running`);
    }
    const now = Date.now();
    entry.lastActivityMs = now;
    const trimmed = line.trim();
    if (trimmed === "go" || trimmed.startsWith("go ")) {
      entry.searching = true;
      entry.searchStartedMs = now;
    } else if (trimmed === "stop" || trimmed === "quit") {
      entry.searching = false;
      entry.searchStartedMs = null;
    }
    entry.child.stdin.write(`${line}\n`);
  }

  reap({ idleProcessTimeoutMs = 0, maxSearchDurationMs = 0 } = {}) {
    const now = Date.now();
    let timedOut = 0;
    let idleEvicted = 0;
    for (const [id, entry] of [...this.engines.entries()]) {
      if (entry.closed) continue;
      if (
        entry.searching &&
        maxSearchDurationMs > 0 &&
        entry.searchStartedMs !== null &&
        now - entry.searchStartedMs >= maxSearchDurationMs
      ) {
        try {
          if (entry.child.stdin && !entry.child.stdin.destroyed) {
            entry.child.stdin.write("stop\n");
          }
        } catch {
          // ignore
        }
        entry.searching = false;
        entry.searchStartedMs = null;
        entry.lastActivityMs = now;
        timedOut++;
        this.broadcast("engine-timeout", { id, reason: "max_search_duration" });
      } else if (
        !entry.searching &&
        idleProcessTimeoutMs > 0 &&
        now - entry.lastActivityMs >= idleProcessTimeoutMs
      ) {
        this.stop(id);
        idleEvicted++;
      }
    }
    return { timedOut, idleEvicted };
  }

  stop(id) {
    const entry = this.engines.get(String(id));
    if (!entry) return false;
    entry.closed = true;
    this.engines.delete(String(id));
    try {
      if (entry.child.stdin && !entry.child.stdin.destroyed) {
        entry.child.stdin.write("quit\n");
        entry.child.stdin.end();
      }
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!entry.child.killed && entry.child.exitCode === null) {
          entry.child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    }, 800).unref();
    return true;
  }

  stopAll() {
    for (const id of [...this.engines.keys()]) {
      this.stop(id);
    }
  }
}

export function createNibblerWebServer(cfg) {
  const pathGuard = new PathGuard({
    dataDir: cfg.dataDir,
    docsDir: cfg.docsDir,
    appSrcDir: APP_SRC_DIR,
    engineDirs: cfg.engineDirs,
    readOnly: cfg.readOnly,
  });

  if (!cfg.readOnly) {
    fs.mkdirSync(path.join(pathGuard.dataDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(pathGuard.dataDir, "engines"), { recursive: true });
  }

  const authToken = cfg.noToken ? "" : (cfg.authToken || generateSessionToken());
  cfg = { ...cfg, authToken };

  const security = new SecurityGuard({
    host: cfg.host,
    allowedHosts: cfg.allowedHosts,
    allowedOrigins: cfg.allowedOrigins,
    authToken: cfg.authToken,
  });

  const sseClients = new Set();
  let lastSseZeroAt = null;

  function addSseClient(res) {
    sseClients.add(res);
    lastSseZeroAt = null;
  }

  function removeSseClient(res) {
    const deleted = sseClients.delete(res);
    if (deleted && sseClients.size === 0) {
      lastSseZeroAt = Date.now();
    }
  }

  function broadcast(event, payload) {
    if (sseClients.size === 0) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        removeSseClient(res);
      }
    }
  }

  const engineMgr = new EngineManager(broadcast);

  const lifecycle = {
    orphanGraceMs: cfg.lifecycle?.orphanGraceMs ?? 10_000,
    idleProcessTimeoutMs: cfg.lifecycle?.idleProcessTimeoutMs ?? 300_000,
    maxSearchDurationMs: cfg.lifecycle?.maxSearchDurationMs ?? 600_000,
    reaperIntervalMs: cfg.lifecycle?.reaperIntervalMs ?? 2_000,
  };

  const keepAliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch {
        removeSseClient(res);
      }
    }
  }, 15_000);
  keepAliveTimer.unref();

  const reaperTimer =
    lifecycle.reaperIntervalMs > 0
      ? setInterval(() => {
          if (
            lifecycle.orphanGraceMs > 0 &&
            sseClients.size === 0 &&
            lastSseZeroAt !== null &&
            Date.now() - lastSseZeroAt >= lifecycle.orphanGraceMs &&
            engineMgr.engines.size > 0
          ) {
            engineMgr.stopAll();
          }
          engineMgr.reap({
            idleProcessTimeoutMs: lifecycle.idleProcessTimeoutMs,
            maxSearchDurationMs: lifecycle.maxSearchDurationMs,
          });
        }, lifecycle.reaperIntervalMs)
      : null;
  reaperTimer?.unref();

  function serveStaticFile(res, filePath) {
    let real;
    try {
      real = fs.realpathSync(filePath);
    } catch {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const allowedStatic = [pathGuard.appSrcDir, path.resolve(__dirname)];
    const ok = allowedStatic.some(
      (root) => real === root || real.startsWith(root + path.sep),
    );
    if (!ok) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    if (!st.isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(real).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": st.size,
      "Cache-Control": ext === ".html" ? "no-store" : "no-cache",
    });
    fs.createReadStream(real).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);

    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = decodeURIComponent(reqUrl.pathname);
    const method = (req.method || "GET").toUpperCase();

    const check = security.checkRequest(method, pathname, reqUrl.searchParams, req.headers);
    if (!check.ok) {
      return sendJson(res, check.status, { error: check.error });
    }

    try {
      // --- API routes ---
      if (pathname === "/api/health" && method === "GET") {
        return sendJson(res, 200, {
          status: "ok",
          version: "2.6.0-web",
          runningEngines: engineMgr.engines.size,
        });
      }

      if (pathname === "/api/meta" && method === "GET") {
        return sendJson(res, 200, buildBootstrapPayload(pathGuard));
      }

      if (pathname === "/api/events" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        addSseClient(res);
        req.on("close", () => {
          removeSseClient(res);
        });
        return;
      }

      if (pathname === "/api/engine/start" && method === "POST") {
        const body = await readJsonBody(req);
        const canonical = pathGuard.validateEngine(body.path);
        const started = engineMgr.start(canonical, body.args || []);
        return sendJson(res, 200, started);
      }

      if (pathname === "/api/engine/send" && method === "POST") {
        const body = await readJsonBody(req);
        if (Array.isArray(body.lines)) {
          for (const line of body.lines) {
            if (typeof line !== "string") {
              throw new PathError("BAD_ARG", "Invalid line in lines[]");
            }
            engineMgr.send(body.id, line);
          }
          return sendJson(res, 200, { ok: true, count: body.lines.length });
        }
        if (typeof body.line !== "string") {
          throw new PathError("BAD_ARG", "Missing line");
        }
        engineMgr.send(body.id, body.line);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === "/api/engine/stop" && method === "POST") {
        const body = await readJsonBody(req);
        if (body.all) {
          engineMgr.stopAll();
        } else {
          engineMgr.stop(body.id);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === "/api/fs/exists" && method === "GET") {
        const p = reqUrl.searchParams.get("path");
        const r = pathGuard.validateExists(p);
        return sendJson(res, 200, { exists: r.exists });
      }

      if (pathname === "/api/fs/stat" && method === "GET") {
        const p = reqUrl.searchParams.get("path");
        const real = pathGuard.validateRead(p);
        const st = fs.statSync(real);
        return sendJson(res, 200, {
          size: st.size,
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
          mtimeMs: st.mtimeMs,
        });
      }

      if (pathname === "/api/fs/readdir" && method === "GET") {
        const p = reqUrl.searchParams.get("path");
        const real = pathGuard.validateRead(p);
        const entries = fs.readdirSync(real, { withFileTypes: true }).map((d) => ({
          name: d.name,
          isDirectory: d.isDirectory(),
          isFile: d.isFile() || d.isSymbolicLink(),
        }));
        return sendJson(res, 200, { entries });
      }

      if (pathname === "/api/fs/read" && method === "GET") {
        const p = reqUrl.searchParams.get("path");
        const real = pathGuard.validateRead(p);
        const data = fs.readFileSync(real);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          "Content-Length": data.length,
        });
        return res.end(data);
      }

      if (pathname === "/api/fs/write" && method === "POST") {
        const p = reqUrl.searchParams.get("path");
        const append = reqUrl.searchParams.get("append") === "1";
        const real = pathGuard.validateWrite(p);
        const body = await readBodyBuffer(req);
        fs.mkdirSync(path.dirname(real), { recursive: true });
        if (append) {
          fs.appendFileSync(real, body);
        } else {
          fs.writeFileSync(real, body);
        }
        return sendJson(res, 200, { ok: true, bytes: body.length });
      }

      if (pathname === "/api/fs/mkdir" && method === "POST") {
        const body = await readJsonBody(req);
        const real = pathGuard.validateWrite(body.path);
        fs.mkdirSync(real, { recursive: true });
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === "/api/asset" && method === "GET") {
        const p = reqUrl.searchParams.get("path");
        const real = pathGuard.validateRead(p);
        const st = fs.statSync(real);
        if (!st.isFile()) {
          throw new PathError("ENOENT", "Not a file");
        }
        const ext = path.extname(real).toLowerCase();
        const mime = MIME_TYPES[ext] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": st.size,
          "Cache-Control": "no-store",
        });
        return fs.createReadStream(real).pipe(res);
      }

      // --- Static routes ---
      if (method === "GET" && (pathname === "/" || pathname === "/nibbler.html" || pathname === "/index.html")) {
        const rawHtml = fs.readFileSync(path.join(APP_SRC_DIR, "nibbler.html"), "utf8");
        const bootstrap = buildBootstrapPayload(pathGuard);
        const rendered = renderWebHtml(rawHtml, cfg.authToken, bootstrap);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(rendered),
        });
        return res.end(rendered);
      }

      if (method === "GET" && pathname === "/web/modules_bundle.js") {
        const bundle = buildModulesBundle();
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Length": Buffer.byteLength(bundle),
        });
        return res.end(bundle);
      }

      if (method === "GET" && pathname.startsWith("/web/")) {
        const rel = pathname.slice("/web/".length);
        // Never serve server-side modules to the browser.
        if (rel.endsWith(".mjs") || rel.includes("..")) {
          res.writeHead(404);
          return res.end("Not found");
        }
        return serveStaticFile(res, path.join(__dirname, rel));
      }

      if (method === "GET") {
        const rel = pathname.replace(/^\/+/, "");
        if (!rel || rel.includes("..") || rel === "main.js") {
          res.writeHead(404);
          return res.end("Not found");
        }
        return serveStaticFile(res, path.join(APP_SRC_DIR, rel));
      }

      return sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      return sendError(res, err);
    }
  });

  function shutdown() {
    clearInterval(keepAliveTimer);
    if (reaperTimer) clearInterval(reaperTimer);
    engineMgr.stopAll();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  }

  return { server, pathGuard, security, engineMgr, authToken, shutdown };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let cfg;
  try {
    cfg = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}\nRun with --help for usage.`);
    process.exit(2);
  }

  const { server, pathGuard, shutdown } = createNibblerWebServer(cfg);

  const onSignal = (sig) => {
    console.error(`[nibbler-web] received ${sig}, stopping active engines...`);
    shutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  server.listen(cfg.port, cfg.host, () => {
    console.error(`[nibbler-web] listening on http://${cfg.host}:${cfg.port}`);
    console.error(`[nibbler-web] data-dir:   ${pathGuard.dataDir}`);
    console.error(`[nibbler-web] docs-dir:   ${pathGuard.docsDir}`);
    if (pathGuard.engineDirs.length > 0) {
      console.error(`[nibbler-web] engine-dir: ${pathGuard.engineDirs.join(", ")}`);
    }
    console.error(`[nibbler-web] read-only:  ${cfg.readOnly}`);
  });
}
