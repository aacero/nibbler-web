"use strict";

// Browser Electron-to-Web shim for Nibbler (files/src/renderer/*.js).
// Runs before renderer/10_globals.js and provides Node/Electron globals & require().

(function () {
  const { getToken, authHeaders, appendToken, getBootstrap, showToast } = window.NibblerWebDialog;
  const BOOT = getBootstrap();
  const DIRS = BOOT.dirs || {};

  // Provide `global` alias expected by Nibbler modules (config_io.js, 99_start.js).
  window.global = window;
  window.__dirname = DIRS.appSrcDir || "/app";
  window.__filename = `${window.__dirname}/nibbler.html`;

  // Provide minimal `process` object (used only for process.memoryUsage() in Dev menu).
  window.process = {
    platform: "linux",
    versions: { node: "web-bridge", electron: "web-bridge" },
    memoryUsage() {
      const m = performance && performance.memory;
      return {
        rss: m ? m.totalJSHeapSize : 0,
        heapTotal: m ? m.totalJSHeapSize : 0,
        heapUsed: m ? m.usedJSHeapSize : 0,
      };
    },
  };

  // --- Lightweight Buffer implementation (Uint8Array subclass) ---
  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder("utf-8");

  class WebBuffer extends Uint8Array {
    static from(input, encoding) {
      if (input instanceof WebBuffer) return new WebBuffer(input);
      if (input instanceof Uint8Array || ArrayBuffer.isView(input)) {
        return new WebBuffer(input.buffer, input.byteOffset, input.byteLength);
      }
      if (input instanceof ArrayBuffer) {
        return new WebBuffer(input);
      }
      if (typeof input === "string") {
        if (encoding === "base64") {
          const bin = atob(input);
          const out = new WebBuffer(bin.length);
          for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
          return out;
        }
        return new WebBuffer(utf8Encoder.encode(input));
      }
      if (Array.isArray(input)) {
        return new WebBuffer(input);
      }
      return new WebBuffer(0);
    }

    static alloc(size) {
      return new WebBuffer(size);
    }

    static isBuffer(obj) {
      return obj instanceof WebBuffer;
    }

    slice(start, end) {
      const sub = super.subarray(start, end);
      return new WebBuffer(sub.buffer, sub.byteOffset, sub.byteLength);
    }

    indexOf(val, byteOffset = 0) {
      const needle = typeof val === "string" ? WebBuffer.from(val) : val instanceof Uint8Array ? val : null;
      const start = Math.max(0, byteOffset | 0);
      if (typeof val === "number") {
        for (let i = start; i < this.length; i++) {
          if (this[i] === (val & 0xff)) return i;
        }
        return -1;
      }
      if (!needle || needle.length === 0) return start <= this.length ? start : -1;
      const limit = this.length - needle.length;
      outer: for (let i = start; i <= limit; i++) {
        for (let j = 0; j < needle.length; j++) {
          if (this[i + j] !== needle[j]) continue outer;
        }
        return i;
      }
      return -1;
    }

    toString(encoding = "utf8", start = 0, end = this.length) {
      const view = this.subarray(start, end);
      if (encoding === "hex") {
        let out = "";
        for (let i = 0; i < view.length; i++) {
          out += view[i].toString(16).padStart(2, "0");
        }
        return out;
      }
      return utf8Decoder.decode(view);
    }
  }

  window.Buffer = WebBuffer;

  // --- POSIX path shim ---
  function normalizePath(p) {
    if (!p) return ".";
    const isAbs = p.startsWith("/");
    const parts = p.split("/");
    const stack = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length > 0 && stack[stack.length - 1] !== "..") {
          stack.pop();
        } else if (!isAbs) {
          stack.push("..");
        }
      } else {
        stack.push(part);
      }
    }
    const joined = stack.join("/");
    return isAbs ? `/${joined}` : joined || ".";
  }

  const pathShim = {
    sep: "/",
    join(...args) {
      return normalizePath(args.filter((a) => typeof a === "string" && a.length > 0).join("/"));
    },
    resolve(...args) {
      let resolved = "";
      for (let i = args.length - 1; i >= 0; i--) {
        const seg = args[i];
        if (!seg) continue;
        resolved = resolved ? `${seg}/${resolved}` : seg;
        if (seg.startsWith("/")) break;
      }
      return normalizePath(resolved);
    },
    dirname(p) {
      const clean = normalizePath(String(p || ""));
      const idx = clean.lastIndexOf("/");
      if (idx === -1) return ".";
      if (idx === 0) return "/";
      return clean.slice(0, idx);
    },
    basename(p, ext) {
      const clean = normalizePath(String(p || ""));
      const idx = clean.lastIndexOf("/");
      let base = idx === -1 ? clean : clean.slice(idx + 1);
      if (ext && base.endsWith(ext)) base = base.slice(0, -ext.length);
      return base;
    },
    extname(p) {
      const base = pathShim.basename(p);
      const idx = base.lastIndexOf(".");
      return idx <= 0 ? "" : base.slice(idx);
    },
  };

  // --- querystring shim (config_io / engineconfig_io read user_data_path from location.search) ---
  const querystringShim = {
    parse(str) {
      const params = new URLSearchParams(str || "");
      const out = { user_data_path: DIRS.userData || "/data" };
      for (const [k, v] of params.entries()) out[k] = v;
      return out;
    },
  };

  // --- Sync XHR helper for Nibbler's handful of sync fs calls ---
  function xhrSyncJson(method, url, body) {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, false);
    const tok = getToken();
    if (tok) xhr.setRequestHeader("X-Session-Token", tok);
    if (body !== undefined) {
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.send(JSON.stringify(body));
    } else {
      xhr.send(null);
    }
    if (xhr.status < 200 || xhr.status >= 300) {
      let msg = `HTTP ${xhr.status}`;
      try {
        msg = JSON.parse(xhr.responseText).error || msg;
      } catch {
        // ignore
      }
      const err = new Error(msg);
      err.status = xhr.status;
      throw err;
    }
    return JSON.parse(xhr.responseText);
  }

  function xhrSyncBinary(url) {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, false);
    const tok = getToken();
    if (tok) xhr.setRequestHeader("X-Session-Token", tok);
    // Sync XHR cannot use responseType="arraybuffer" in browsers; x-user-defined preserves raw bytes.
    xhr.overrideMimeType("text/plain; charset=x-user-defined");
    xhr.send(null);
    if (xhr.status < 200 || xhr.status >= 300) {
      const err = new Error(`Failed to read file (HTTP ${xhr.status})`);
      err.status = xhr.status;
      throw err;
    }
    const text = xhr.responseText;
    const buf = WebBuffer.alloc(text.length);
    for (let i = 0; i < text.length; i++) {
      buf[i] = text.charCodeAt(i) & 0xff;
    }
    return buf;
  }

  // In-memory cache of bootstrap files so startup config_io/engineconfig_io are instant.
  const configPath = pathShim.join(DIRS.userData || "", "config.json");
  const enginesPath = pathShim.join(DIRS.userData || "", "engines.json");
  const scriptsDir = pathShim.join(DIRS.userData || "", "scripts");
  const piecesDir = DIRS.piecesDir || pathShim.join(DIRS.appSrcDir || "", "pieces");
  const pieceSet = new Set((BOOT.files && BOOT.files.pieces) || []);

  const memTextCache = new Map();
  if (BOOT.files && typeof BOOT.files.configRaw === "string") {
    memTextCache.set(configPath, BOOT.files.configRaw);
  }
  if (BOOT.files && typeof BOOT.files.enginesRaw === "string") {
    memTextCache.set(enginesPath, BOOT.files.enginesRaw);
  }

  const fsShim = {
    existsSync(p) {
      if (!p || typeof p !== "string") return false;
      const norm = pathShim.resolve(p);
      if (memTextCache.has(norm)) return true;
      if (norm === scriptsDir) return true;
      if (pathShim.dirname(norm) === piecesDir) {
        return pieceSet.has(pathShim.basename(norm));
      }
      try {
        const res = xhrSyncJson("GET", `/api/fs/exists?path=${encodeURIComponent(norm)}`);
        return Boolean(res.exists);
      } catch {
        return false;
      }
    },

    statSync(p) {
      const norm = pathShim.resolve(p);
      const st = xhrSyncJson("GET", `/api/fs/stat?path=${encodeURIComponent(norm)}`);
      return {
        size: st.size,
        isFile: () => Boolean(st.isFile),
        isDirectory: () => Boolean(st.isDirectory),
      };
    },

    readdirSync(p) {
      const norm = pathShim.resolve(p);
      if (norm === scriptsDir && BOOT.files && Array.isArray(BOOT.files.scripts)) {
        return [...BOOT.files.scripts];
      }
      const res = xhrSyncJson("GET", `/api/fs/readdir?path=${encodeURIComponent(norm)}`);
      return (res.entries || []).map((e) => e.name);
    },

    mkdirSync(p) {
      const norm = pathShim.resolve(p);
      xhrSyncJson("POST", "/api/fs/mkdir", { path: norm });
    },

    readFileSync(p, encoding) {
      const norm = pathShim.resolve(p);
      if (memTextCache.has(norm)) {
        const str = memTextCache.get(norm);
        return encoding ? str : WebBuffer.from(str);
      }
      const buf = xhrSyncBinary(`/api/fs/read?path=${encodeURIComponent(norm)}`);
      return encoding ? buf.toString(encoding) : buf;
    },

    readFile(p, encodingOrCb, maybeCb) {
      const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
      const encoding = typeof encodingOrCb === "string" ? encodingOrCb : null;
      const norm = pathShim.resolve(p);
      fetch(`/api/fs/read?path=${encodeURIComponent(norm)}`, {
        headers: authHeaders(),
        credentials: "same-origin",
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const ab = await res.arrayBuffer();
          const buf = new WebBuffer(ab);
          cb(null, encoding ? buf.toString(encoding) : buf);
        })
        .catch((err) => cb(err));
    },

    writeFileSync(p, data) {
      const norm = pathShim.resolve(p);
      if (typeof data === "string" && (norm === configPath || norm === enginesPath)) {
        memTextCache.set(norm, data);
      }
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/fs/write?path=${encodeURIComponent(norm)}`, false);
      const tok = getToken();
      if (tok) xhr.setRequestHeader("X-Session-Token", tok);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.send(data instanceof Uint8Array ? data : String(data));
      if (xhr.status < 200 || xhr.status >= 300) {
        let msg = `Failed to write ${norm} (HTTP ${xhr.status})`;
        try {
          msg = JSON.parse(xhr.responseText).error || msg;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
    },

    createWriteStream(p, opts) {
      const norm = pathShim.resolve(p);
      const append = opts && opts.flags === "a";
      let first = true;
      const listeners = new Map();
      return {
        on(ev, fn) {
          listeners.set(ev, fn);
          return this;
        },
        write(chunk) {
          const useAppend = append || !first;
          first = false;
          fetch(`/api/fs/write?path=${encodeURIComponent(norm)}&append=${useAppend ? "1" : "0"}`, {
            method: "POST",
            headers: authHeaders({ "Content-Type": "application/octet-stream" }),
            body: typeof chunk === "string" ? chunk : chunk,
            credentials: "same-origin",
          }).catch((err) => {
            const fn = listeners.get("error");
            if (fn) fn(err);
          });
          return true;
        },
        end() {},
      };
    },
  };

  // --- Shared SSE connection for server-side UCI engine streaming ---
  const activeEngines = new Map();
  let sseSource = null;

  function ensureSse() {
    if (sseSource) return sseSource;
    sseSource = new EventSource(appendToken("/api/events"));
    sseSource.addEventListener("engine-stdout", (ev) => {
      try {
        const { id, line } = JSON.parse(ev.data);
        const proc = activeEngines.get(String(id));
        if (proc) proc._emitStdoutLine(line);
      } catch {
        // ignore
      }
    });
    sseSource.addEventListener("engine-stderr", (ev) => {
      try {
        const { id, line } = JSON.parse(ev.data);
        const proc = activeEngines.get(String(id));
        if (proc) proc._emitStderrLine(line);
      } catch {
        // ignore
      }
    });
    sseSource.addEventListener("engine-error", (ev) => {
      try {
        const { id, error } = JSON.parse(ev.data);
        const proc = activeEngines.get(String(id));
        if (proc) proc._emit("error", new Error(error));
      } catch {
        // ignore
      }
    });
    sseSource.addEventListener("engine-exit", (ev) => {
      try {
        const { id, code } = JSON.parse(ev.data);
        const proc = activeEngines.get(String(id));
        if (proc) {
          activeEngines.delete(String(id));
          proc._emit("exit", code);
        }
      } catch {
        // ignore
      }
    });
    sseSource.addEventListener("engine-timeout", () => {
      showToast("Analysis paused after time limit (press Go or Space to resume)", "warning");
    });
    return sseSource;
  }

  function closeSse() {
    if (sseSource) {
      try {
        sseSource.close();
      } catch {
        // ignore
      }
      sseSource = null;
    }
  }

  class LineEmitter {
    constructor() {
      this._listeners = [];
    }
    on(event, fn) {
      if (event === "line") this._listeners.push(fn);
      return this;
    }
    removeAllListeners() {
      this._listeners = [];
    }
    _pushLine(line) {
      for (const fn of [...this._listeners]) {
        try {
          fn(line);
        } catch (err) {
          console.error("[nibbler-web] engine line handler error:", err);
        }
      }
    }
  }

  const childProcessShim = {
    spawn(filepath, args) {
      ensureSse();
      let engineId = null;
      const stdoutEmitter = new LineEmitter();
      const stderrEmitter = new LineEmitter();
      const pendingLines = [];
      let flushScheduled = false;
      let flushInFlight = false;
      let stdinBuf = "";
      let killed = false;
      const eventHandlers = new Map();

      async function drainOutbox() {
        if (flushInFlight || killed || !engineId || pendingLines.length === 0) return;
        flushInFlight = true;
        try {
          while (!killed && engineId && pendingLines.length > 0) {
            const batch = pendingLines.splice(0, pendingLines.length);
            await fetch("/api/engine/send", {
              method: "POST",
              headers: authHeaders({ "Content-Type": "application/json" }),
              body: JSON.stringify({ id: engineId, lines: batch }),
              credentials: "same-origin",
            });
          }
        } catch (err) {
          console.error("[nibbler-web] engine send error:", err);
        } finally {
          flushInFlight = false;
          if (!killed && engineId && pendingLines.length > 0) {
            scheduleFlush();
          }
        }
      }

      function scheduleFlush() {
        if (flushScheduled || flushInFlight || killed || !engineId) return;
        flushScheduled = true;
        queueMicrotask(() => {
          flushScheduled = false;
          void drainOutbox();
        });
      }

      const proc = {
        stdout: stdoutEmitter,
        stderr: stderrEmitter,
        stdin: {
          write(chunk) {
            if (killed) return false;
            stdinBuf += String(chunk);
            const parts = stdinBuf.split("\n");
            stdinBuf = parts.pop() || "";
            for (const rawLine of parts) {
              const line = rawLine.replace(/\r$/, "");
              if (!line) continue;
              pendingLines.push(line);
            }
            if (engineId && pendingLines.length > 0) {
              scheduleFlush();
            }
            return true;
          },
        },
        once(event, fn) {
          if (!eventHandlers.has(event)) eventHandlers.set(event, []);
          eventHandlers.get(event).push({ fn, once: true });
          return proc;
        },
        on(event, fn) {
          if (!eventHandlers.has(event)) eventHandlers.set(event, []);
          eventHandlers.get(event).push({ fn, once: false });
          return proc;
        },
        kill() {
          if (killed) return;
          killed = true;
          pendingLines.length = 0;
          if (engineId) {
            const id = engineId;
            activeEngines.delete(id);
            fetch("/api/engine/stop", {
              method: "POST",
              headers: authHeaders({ "Content-Type": "application/json" }),
              body: JSON.stringify({ id }),
              credentials: "same-origin",
            }).catch(() => {});
          }
        },
        _emit(event, payload) {
          const list = eventHandlers.get(event);
          if (!list) return;
          const remaining = [];
          for (const item of list) {
            try {
              item.fn(payload);
            } catch (err) {
              console.error(err);
            }
            if (!item.once) remaining.push(item);
          }
          eventHandlers.set(event, remaining);
        },
        _emitStdoutLine(line) {
          stdoutEmitter._pushLine(line);
        },
        _emitStderrLine(line) {
          stderrEmitter._pushLine(line);
        },
      };

      // Start engine synchronously enough to obtain engineId before initial UCI commands flood in,
      // while never blocking SSE event dispatch.
      try {
        const res = xhrSyncJson("POST", "/api/engine/start", {
          path: filepath,
          args: Array.isArray(args) ? args : [],
        });
        engineId = String(res.id);
        activeEngines.set(engineId, proc);
        if (pendingLines.length > 0) {
          scheduleFlush();
        }
      } catch (err) {
        setTimeout(() => proc._emit("error", err), 0);
      }

      return proc;
    },
  };

  const readlineShim = {
    createInterface({ input }) {
      return input;
    },
  };

  // --- Electron IPC shim (bridged directly to web/menubar.js) ---
  const ipcListeners = new Map();
  const ackListeners = new Map();

  const ipcRendererShim = {
    on(channel, fn) {
      if (!ipcListeners.has(channel)) ipcListeners.set(channel, []);
      ipcListeners.get(channel).push(fn);
    },
    once(channel, fn) {
      const wrapped = (ev, msg) => {
        const list = ipcListeners.get(channel) || [];
        ipcListeners.set(channel, list.filter((f) => f !== wrapped));
        fn(ev, msg);
      };
      this.on(channel, wrapped);
    },
    send(channel, msg) {
      if (channel === "set_title" && typeof msg === "string") {
        document.title = msg;
      } else if (channel === "alert") {
        showToast(String(msg || ""), "warning");
      } else if (channel === "web_link" && typeof msg === "string") {
        window.open(msg, "_blank", "noopener,noreferrer");
      } else if (channel === "set_clipboard_text" && typeof msg === "string") {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(msg).then(
            () => showToast("Copied to clipboard", "success"),
            () => showToast("Clipboard write denied by browser", "warning"),
          );
        }
      } else if (channel === "terminate") {
        fetch("/api/engine/stop", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ all: true }),
          credentials: "same-origin",
        }).catch(() => {});
        showToast("Stopped active engines", "success");
      }

      const handlers = ackListeners.get(channel) || [];
      for (const fn of handlers) {
        try {
          fn(msg);
        } catch (err) {
          console.error(err);
        }
      }
    },
  };

  window.NibblerWebIPC = {
    dispatchToRenderer(channel, msg) {
      const list = ipcListeners.get(channel) || [];
      for (const fn of list) {
        fn({}, msg);
      }
    },
    onAck(channel, fn) {
      if (!ackListeners.has(channel)) ackListeners.set(channel, []);
      ackListeners.get(channel).push(fn);
    },
    stopAllEngines() {
      for (const proc of [...activeEngines.values()]) proc.kill();
      fetch("/api/engine/stop", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ all: true }),
        credentials: "same-origin",
      }).catch(() => {});
    },
  };

  // --- Images shim (serves built-in pieces via /pieces/ and custom dirs via /api/asset) ---
  const imagesShim = {
    ready: false,
    load_id: 0,
    fully_loaded() {
      return this.ready;
    },
    validate_folder(directory) {
      if (typeof directory !== "string" || !directory) return false;
      for (const c of "KkQqRrBbNnPp") {
        const up = c.toUpperCase();
        if (!fsShim.existsSync(pathShim.join(directory, `${up}.svg`)) &&
            !fsShim.existsSync(pathShim.join(directory, `${up}.png`))) {
          return false;
        }
        if (!fsShim.existsSync(pathShim.join(directory, `_${up}.svg`)) &&
            !fsShim.existsSync(pathShim.join(directory, `_${up}.png`))) {
          return false;
        }
      }
      return true;
    },
    load_from(directory, callback) {
      const normDir = pathShim.resolve(directory);
      const isBuiltin = normDir === piecesDir;
      const loadId = ++imagesShim.load_id;
      const nextSprites = Object.create(null);
      let loaded = 0;
      let finished = false;

      const finish = (ok) => {
        if (finished || imagesShim.load_id !== loadId) return;
        finished = true;
        if (ok) {
          for (const c of "KkQqRrBbNnPp") {
            imagesShim[c] = nextSprites[c];
          }
          imagesShim.ready = true;
        }
        if (callback) callback(ok);
      };

      for (const c of "KkQqRrBbNnPp") {
        const name = c === c.toUpperCase() ? c : `_${c.toUpperCase()}`;
        let filename = null;
        if (isBuiltin) {
          filename = pieceSet.has(`${name}.svg`) ? `${name}.svg` : `${name}.png`;
        } else if (fsShim.existsSync(pathShim.join(normDir, `${name}.svg`))) {
          filename = `${name}.svg`;
        } else if (fsShim.existsSync(pathShim.join(normDir, `${name}.png`))) {
          filename = `${name}.png`;
        }
        if (!filename) {
          finish(false);
          return;
        }
        const img = new Image();
        img.addEventListener("load", () => {
          if (++loaded === 12) finish(true);
        }, { once: true });
        img.addEventListener("error", () => finish(false), { once: true });
        const url = isBuiltin
          ? `pieces/${encodeURIComponent(filename)}`
          : appendToken(`/api/asset?path=${encodeURIComponent(pathShim.join(normDir, filename))}`);
        img.src = url;
        img.string_for_bg_style = `url("${img.src}")`;
        nextSprites[c] = img;
      }
    },
  };

  // --- Module loader for require(...) ---
  const builtinModules = {
    electron: {
      ipcRenderer: ipcRendererShim,
      webUtils: {
        getPathForFile(file) {
          return file && file.path ? file.path : "";
        },
      },
    },
    fs: fsShim,
    path: pathShim,
    child_process: childProcessShim,
    readline: readlineShim,
    querystring: querystringShim,
    util: { TextDecoder, TextEncoder },
    "./modules/images": imagesShim,
  };

  const moduleCache = Object.create(null);

  function resolveModuleKey(id, parentKey) {
    if (builtinModules[id]) return id;
    if (id.startsWith("./") && parentKey && parentKey.startsWith("./modules/")) {
      return `./modules/${id.slice(2).replace(/\.js$/, "")}`;
    }
    return id.replace(/\.js$/, "");
  }

  function makeRequire(parentKey) {
    return function webRequire(id) {
      const key = resolveModuleKey(id, parentKey);
      if (builtinModules[key]) return builtinModules[key];
      if (moduleCache[key]) return moduleCache[key].exports;

      const factory = window.__NIBBLER_MODULES__ && window.__NIBBLER_MODULES__[key];
      if (!factory) {
        throw new Error(`Module not found in web shim: ${id} (resolved: ${key})`);
      }
      const mod = { exports: {} };
      moduleCache[key] = mod;
      factory(mod.exports, makeRequire(key), mod, `${key}.js`, window.__dirname);
      return mod.exports;
    };
  }

  window.require = makeRequire("");

  // Stop spawned engines and close SSE cleanly on pagehide (works on mobile & desktop).
  window.addEventListener("pagehide", () => {
    try {
      closeSse();
      if (activeEngines.size > 0) {
        fetch("/api/engine/stop", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ all: true }),
          keepalive: true,
          credentials: "same-origin",
        }).catch(() => {});
      }
    } catch {
      // ignore
    }
  });

  window.addEventListener("pageshow", (ev) => {
    if (ev.persisted && activeEngines.size > 0) {
      ensureSse();
    }
  });
})();
