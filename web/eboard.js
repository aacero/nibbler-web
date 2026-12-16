"use strict";

// Browser-native Chessnut E-Board Suite for nibbler-web
// Supports Chessnut Pro/Air/Go (WebHID USB + Web Bluetooth) and Chessnut Evo (WebSocket wss://)
// with RGB LEDs, sleeping-Evo heartbeat watchdog, 3-way White/Black/Auto orientation,
// debounced move + castling + takeback reconciler, and 1s King-lift engine hint.

(function () {
  const { showToast } = window.NibblerWebDialog;

  const CHESSNUT_USB_VENDOR_ID = 0x2d80;
  const CHESSNUT_FEN_SERVICE_UUID = "1b7e8261-2877-41c3-b46e-cf057c562023";
  const CHESSNUT_FEN_CHAR_UUID = "1b7e8262-2877-41c3-b46e-cf057c562023";
  const CHESSNUT_OP_SERVICE_UUID = "1b7e8271-2877-41c3-b46e-cf057c562023";
  const CHESSNUT_OP_WRITE_CHAR_UUID = "1b7e8272-2877-41c3-b46e-cf057c562023";
  const CHESSNUT_OP_NOTIFY_CHAR_UUID = "1b7e8273-2877-41c3-b46e-cf057c562023";

  const CMD_REALTIME_MODE = new Uint8Array([0x21, 0x01, 0x00]);
  const CMD_BATTERY_QUERY = new Uint8Array([0x29, 0x01, 0x00]);
  const PIECE_BY_NIBBLE = ["", "q", "k", "b", "p", "n", "R", "P", "r", "B", "N", "Q", "K"];
  const VALID_PIECES = new Set(["P", "N", "B", "R", "Q", "K", "p", "n", "b", "r", "q", "k"]);

  const EVO_LED_GUIDE_FROM = "0 140 255";
  const EVO_LED_GUIDE_TO = "0 210 70";
  const EVO_LED_MISMATCH = "255 75 0";
  const EVO_MIN_WRITE_INTERVAL_MS = 20;
  const EVO_HEARTBEAT_INTERVAL_MS = 10_000;
  const EVO_HEARTBEAT_TIMEOUT_MS = 4_000;

  const STORAGE_EVO_URL = "nibbler-web:evo-url";
  const STORAGE_ORIENT = "nibbler-web:eboard-orientation";
  const STORAGE_SOUND = "nibbler-web:eboard-sound";
  const STORAGE_DISC_SOUND = "nibbler-web:eboard-disconnect-sound";
  const SESSION_EVO_AUTO = "nibbler-web:evo-session-url";

  // --- Audio cues (WebAudio, zero asset dependencies) ---
  let audioCtx = null;
  function getAudio() {
    if (!audioCtx && typeof AudioContext !== "undefined") {
      audioCtx = new AudioContext();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone(notes) {
    try {
      const ctx = getAudio();
      if (!ctx) return;
      const now = ctx.currentTime;
      for (const n of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = n.type || "sine";
        osc.frequency.setValueAtTime(n.freq, now + (n.offset || 0));
        gain.gain.setValueAtTime(0.0001, now + (n.offset || 0));
        gain.gain.exponentialRampToValueAtTime(n.vol || 0.06, now + (n.offset || 0) + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + (n.offset || 0) + (n.dur || 0.12));
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + (n.offset || 0));
        osc.stop(now + (n.offset || 0) + (n.dur || 0.12) + 0.02);
      }
    } catch {
      // ignore audio errors
    }
  }

  const playMoveCue = () => playTone([{ freq: 520, dur: 0.07, vol: 0.05 }]);
  const playHintCue = () => playTone([{ freq: 660, dur: 0.08 }, { freq: 880, offset: 0.09, dur: 0.1 }]);
  // Four descending two-tone chimes across ~4.6s so an idle Bluetooth speaker
  // has ~2s to wake up and still plays at least 2.5 clear chimes.
  const playDisconnectCue = () =>
    playTone([
      { freq: 440, offset: 0.0, dur: 0.16, type: "triangle", vol: 0.11 },
      { freq: 310, offset: 0.18, dur: 0.24, type: "triangle", vol: 0.11 },
      { freq: 440, offset: 1.4, dur: 0.16, type: "triangle", vol: 0.11 },
      { freq: 310, offset: 1.58, dur: 0.24, type: "triangle", vol: 0.11 },
      { freq: 440, offset: 2.8, dur: 0.16, type: "triangle", vol: 0.11 },
      { freq: 310, offset: 2.98, dur: 0.24, type: "triangle", vol: 0.11 },
      { freq: 440, offset: 4.2, dur: 0.16, type: "triangle", vol: 0.11 },
      { freq: 310, offset: 4.38, dur: 0.32, type: "triangle", vol: 0.11 },
    ]);

  // --- Placement helpers ---
  function placementFromFen(fen) {
    return String(fen || "").trim().split(/\s+/)[0] || "";
  }

  function expandPlacement(placement) {
    const out = new Array(64).fill("");
    const ranks = placement.split("/");
    if (ranks.length !== 8) return null;
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of ranks[r]) {
        if (ch >= "1" && ch <= "8") {
          f += ch.charCodeAt(0) - 48;
        } else if (VALID_PIECES.has(ch)) {
          if (f > 7) return null;
          out[r * 8 + f] = ch;
          f++;
        } else {
          return null;
        }
      }
      if (f !== 8) return null;
    }
    return out;
  }

  function indexToSquare(idx) {
    const r = Math.floor(idx / 8);
    const f = idx % 8;
    return String.fromCharCode(97 + f) + String(8 - r);
  }

  function diffSquares(aPlacement, bPlacement) {
    const a = expandPlacement(aPlacement);
    const b = expandPlacement(bPlacement);
    if (!a || !b) return [];
    const diffs = [];
    for (let i = 0; i < 64; i++) {
      if (a[i] !== b[i]) diffs.push(indexToSquare(i));
    }
    return diffs;
  }

  function decodeChessnutPlacement(boardBytes, flipped) {
    if (!boardBytes || boardBytes.length < 32) return null;
    const wire = new Array(64);
    for (let i = 0; i < 32; i++) {
      const b = boardBytes[i];
      wire[i * 2] = PIECE_BY_NIBBLE[b & 0x0f] || "";
      wire[i * 2 + 1] = PIECE_BY_NIBBLE[(b >> 4) & 0x0f] || "";
    }
    const ranks = [];
    for (let r = 0; r < 8; r++) {
      let s = "";
      let empty = 0;
      for (let f = 0; f < 8; f++) {
        const idx = flipped ? (7 - r) * 8 + f : r * 8 + (7 - f);
        const p = wire[idx];
        if (!p) {
          empty++;
        } else {
          if (empty > 0) {
            s += String(empty);
            empty = 0;
          }
          s += p;
        }
      }
      if (empty > 0) s += String(empty);
      ranks.push(s);
    }
    return ranks.join("/");
  }

  function encodeChessnutLeds(squares, flipped) {
    const pkt = new Uint8Array(10);
    pkt[0] = 0x0a;
    pkt[1] = 0x08;
    for (const sq of squares) {
      if (!sq || sq.length !== 2) continue;
      const file = sq.charCodeAt(0) - 97;
      const rank = sq.charCodeAt(1) - 49;
      if (file < 0 || file > 7 || rank < 0 || rank > 7) continue;
      const physRow = flipped ? rank : 7 - rank;
      const physFile = flipped ? 7 - file : file;
      pkt[2 + physRow] |= 1 << (7 - physFile);
    }
    return pkt;
  }

  function parseEvoPlacement(raw, flipped) {
    const placement = placementFromFen(raw);
    const squares = expandPlacement(placement);
    if (!squares) return null;
    const ranks = [];
    for (let r = 0; r < 8; r++) {
      let s = "";
      let empty = 0;
      for (let f = 0; f < 8; f++) {
        const idx = r * 8 + f;
        const p = squares[flipped ? 63 - idx : idx];
        if (!p) {
          empty++;
        } else {
          if (empty > 0) {
            s += String(empty);
            empty = 0;
          }
          s += p;
        }
      }
      if (empty > 0) s += String(empty);
      ranks.push(s);
    }
    return ranks.join("/");
  }

  function encodeEvoLedIndex(sq, flipped) {
    if (!sq || sq.length !== 2) return null;
    const file = sq.charCodeAt(0) - 97;
    const rank = sq.charCodeAt(1) - 49;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
    const idx = (7 - rank) * 8 + file;
    return flipped ? 63 - idx : idx;
  }

  // --- Adapters ---
  class ChessnutEvoAdapter {
    constructor() {
      this.id = "chessnut-evo";
      this.ws = null;
      this.flipped = false;
      this.lastRawCanonical = null;
      this.litLeds = new Map();
      this.writeQueue = Promise.resolve();
      this.lastWriteAt = 0;
      this.ledBatchSeq = 0;
      this.hbInterval = null;
      this.hbDeadline = null;
      this.lastMessageAt = 0;
      this.onPlacement = null;
      this.onStatus = null;
      this.connectedUrl = "";
      this.intentionalClose = false;
    }

    async _paceAndSend(ws, cmd) {
      if (!ws || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return false;
      const elapsed = Date.now() - this.lastWriteAt;
      if (elapsed < EVO_MIN_WRITE_INTERVAL_MS) {
        await new Promise((r) => setTimeout(r, EVO_MIN_WRITE_INTERVAL_MS - elapsed));
      }
      if (!ws || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(cmd);
        this.lastWriteAt = Date.now();
        return true;
      } catch {
        return false;
      }
    }

    async connect(rawUrl, { onPlacement, onStatus }) {
      await this.disconnect();
      this.onPlacement = onPlacement;
      this.onStatus = onStatus;
      this.intentionalClose = false;
      this.lastRawCanonical = null;

      let url = rawUrl.trim();
      if (!url) throw new Error("Enter the Chessnut Evo WebSocket URL (e.g. wss://myhost.tailnet.ts.net:8889)");
      if (!/^wss?:\/\//i.test(url)) url = `ws://${url}`;
      const parsed = new URL(url);
      if (window.location.protocol === "https:" && parsed.protocol === "ws:" && !/^(localhost|127\.0\.0\.1|::1)$/.test(parsed.hostname)) {
        throw new Error("HTTPS page blocks insecure ws:// — use wss://<your-host>:8889");
      }
      this.connectedUrl = parsed.toString();

      onStatus({ state: "connecting", detail: `Connecting to ${parsed.host}…` });

      await new Promise((resolve, reject) => {
        const ws = new WebSocket(this.connectedUrl);
        this.ws = ws;
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { ws.close(); } catch {}
            reject(new Error("Timed out connecting to Chessnut Evo"));
          }
        }, 5000);

        ws.onopen = () => {
          clearTimeout(timer);
          settled = true;
          this.litLeds.clear();
          this.lastMessageAt = Date.now();
          onStatus({ state: "connected", detail: `Evo (${parsed.host})` });
          this.startHeartbeat();
          // Clear stale LEDs then request initial FEN with 20ms pacing
          const runInit = async () => {
            await this._paceAndSend(ws, "led off");
            await this._paceAndSend(ws, "fen");
          };
          this.writeQueue = this.writeQueue.then(runInit, runInit);
          resolve();
        };

        ws.onmessage = (ev) => {
          this.lastMessageAt = Date.now();
          this.clearHeartbeatDeadline();
          const text = typeof ev.data === "string" ? ev.data : "";
          const canonical = parseEvoPlacement(text, false);
          if (!canonical) return;
          // Deduplicate unchanged heartbeat FEN frames so they never re-trigger reconciler
          if (canonical === this.lastRawCanonical) return;
          this.lastRawCanonical = canonical;
          const pl = this.flipped ? parseEvoPlacement(canonical, true) : canonical;
          if (pl && this.onPlacement) this.onPlacement(pl);
        };

        ws.onerror = () => {
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            reject(new Error(`Could not connect to ${parsed.host}`));
          }
        };

        ws.onclose = () => {
          this.stopHeartbeat();
          this.litLeds.clear();
          this.lastRawCanonical = null;
          if (this.ws === ws) this.ws = null;
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            reject(new Error("WebSocket closed before opening"));
            return;
          }
          if (!this.intentionalClose && this.onStatus) {
            this.onStatus({
              state: "disconnected",
              unexpected: true,
              detail: "Chessnut Evo disconnected (board asleep or network dropped)",
            });
          }
        };
      });
    }

    startHeartbeat() {
      this.stopHeartbeat();
      this.hbInterval = setInterval(() => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        // Only probe when idle so active play generates zero extra traffic
        if (Date.now() - this.lastMessageAt < EVO_HEARTBEAT_INTERVAL_MS - 1500) return;
        const ws = this.ws;
        const probe = async () => {
          const ok = await this._paceAndSend(ws, "fen");
          if (!ok) return;
          this.clearHeartbeatDeadline();
          this.hbDeadline = setTimeout(() => {
            this.hbDeadline = null;
            if (this.ws !== ws) return;
            // Half-open socket: detach immediately rather than waiting on TCP close ACK
            this.stopHeartbeat();
            this.ws = null;
            this.litLeds.clear();
            this.lastRawCanonical = null;
            try {
              ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
              ws.close();
            } catch {}
            if (!this.intentionalClose && this.onStatus) {
              this.onStatus({
                state: "disconnected",
                unexpected: true,
                detail: "Chessnut Evo stopped responding (asleep or network lost)",
              });
            }
          }, EVO_HEARTBEAT_TIMEOUT_MS);
        };
        this.writeQueue = this.writeQueue.then(probe, probe);
      }, EVO_HEARTBEAT_INTERVAL_MS);
    }

    clearHeartbeatDeadline() {
      if (this.hbDeadline) {
        clearTimeout(this.hbDeadline);
        this.hbDeadline = null;
      }
    }

    stopHeartbeat() {
      if (this.hbInterval) {
        clearInterval(this.hbInterval);
        this.hbInterval = null;
      }
      this.clearHeartbeatDeadline();
    }

    setFlipped(flipped) {
      if (this.flipped === flipped) return;
      this.flipped = flipped;
      if (this.lastRawCanonical && this.onPlacement) {
        const pl = this.flipped
          ? parseEvoPlacement(this.lastRawCanonical, true)
          : this.lastRawCanonical;
        if (pl) this.onPlacement(pl);
      }
    }

    setLeds(squares, tone) {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const next = new Map();
      for (let i = 0; i < squares.length; i++) {
        const idx = encodeEvoLedIndex(squares[i], this.flipped);
        if (idx === null) continue;
        const color =
          tone === "guide"
            ? squares.length === 2 && i === 0
              ? EVO_LED_GUIDE_FROM
              : EVO_LED_GUIDE_TO
            : EVO_LED_MISMATCH;
        next.set(idx, color);
      }

      const seq = ++this.ledBatchSeq;
      const run = async () => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.ledBatchSeq !== seq) return;
        const cmds = [];
        if (next.size === 0) {
          // Always send "led off" so any stale hardware LEDs are guaranteed cleared
          cmds.push("led off");
        } else {
          // Check if target map is already identical to litLeds
          let same = this.litLeds.size === next.size;
          if (same) {
            for (const [idx, color] of next) {
              if (this.litLeds.get(idx) !== color) {
                same = false;
                break;
              }
            }
          }
          if (!same) {
            let offCount = 0;
            for (const idx of this.litLeds.keys()) {
              if (!next.has(idx)) offCount++;
            }
            // For guided moves or large clears, send "led off" first so stale LEDs never linger.
            // For mismatch updates (e.g. returning pieces to startpos), only turn off fixed squares
            // individually so remaining amber LEDs never flicker!
            if (tone === "guide" || offCount > next.size + 4) {
              cmds.push("led off");
              for (const [idx, color] of next) cmds.push(`led ${idx} true ${color}`);
            } else {
              for (const idx of this.litLeds.keys()) {
                if (!next.has(idx)) cmds.push(`led ${idx} false 0 0 0`);
              }
              for (const [idx, color] of next) {
                if (this.litLeds.get(idx) !== color) cmds.push(`led ${idx} true ${color}`);
              }
            }
          }
        }
        for (const cmd of cmds) {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.ledBatchSeq !== seq) return;
          const sent = await this._paceAndSend(ws, cmd);
          if (!sent) return;
          if (cmd === "led off") {
            this.litLeds.clear();
          } else {
            const parts = cmd.split(" ");
            const idx = Number(parts[1]);
            if (parts[2] === "true") this.litLeds.set(idx, parts.slice(3).join(" "));
            else if (parts[2] === "false") this.litLeds.delete(idx);
          }
        }
      };

      this.writeQueue = this.writeQueue.then(run, run);
    }

    async disconnect() {
      this.intentionalClose = true;
      this.ledBatchSeq++;
      this.stopHeartbeat();
      if (this.ws) {
        try {
          if (this.ws.readyState === WebSocket.OPEN) this.ws.send("led off");
          this.ws.close();
        } catch {}
        this.ws = null;
      }
      this.litLeds.clear();
      this.lastRawCanonical = null;
    }
  }

  class ChessnutUsbAdapter {
    constructor() {
      this.id = "chessnut-usb";
      this.device = null;
      this.flipped = false;
      this.lastBytes = null;
      this.onPlacement = null;
      this.onStatus = null;
      this._onInput = (e) => {
        const bytes = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
        let slice = null;
        if (e.reportId === 0x01 && bytes.length >= 33 && (bytes[0] === 0x3d || bytes[0] === 0x24)) {
          slice = bytes.subarray(1, 33);
        } else if (bytes.length >= 34 && bytes[0] === 0x01 && (bytes[1] === 0x3d || bytes[1] === 0x24)) {
          slice = bytes.subarray(2, 34);
        }
        if (slice) {
          this.lastBytes = new Uint8Array(slice);
          const pl = decodeChessnutPlacement(this.lastBytes, this.flipped);
          if (pl && this.onPlacement) this.onPlacement(pl);
        }
      };
    }

    async connect({ onPlacement, onStatus }) {
      if (!navigator.hid) throw new Error("WebHID is not supported in this browser (use Chromium/Chrome)");
      await this.disconnect();
      this.onPlacement = onPlacement;
      this.onStatus = onStatus;
      const devices = await navigator.hid.requestDevice({ filters: [{ vendorId: CHESSNUT_USB_VENDOR_ID }] });
      if (!devices || devices.length === 0) throw new Error("No Chessnut USB device selected");
      const dev = devices[0];
      if (!dev.opened) await dev.open();
      this.device = dev;
      dev.addEventListener("inputreport", this._onInput);
      await this._send(CMD_REALTIME_MODE);
      await this._send(CMD_BATTERY_QUERY);
      onStatus({ state: "connected", detail: dev.productName || "Chessnut USB" });
    }

    async _send(pkt) {
      if (!this.device || !this.device.opened) return;
      const reportId = pkt[0];
      await this.device.sendReport(reportId, pkt.subarray(1));
    }

    setFlipped(flipped) {
      if (this.flipped === flipped) return;
      this.flipped = flipped;
      if (this.lastBytes && this.onPlacement) {
        const pl = decodeChessnutPlacement(this.lastBytes, this.flipped);
        if (pl) this.onPlacement(pl);
      }
    }

    setLeds(squares) {
      void this._send(encodeChessnutLeds(squares, this.flipped)).catch(() => {});
    }

    async disconnect() {
      if (this.device) {
        try {
          await this._send(encodeChessnutLeds([], this.flipped));
          this.device.removeEventListener("inputreport", this._onInput);
          if (this.device.opened) await this.device.close();
        } catch {}
        this.device = null;
      }
      this.lastBytes = null;
    }
  }

  class ChessnutBleAdapter {
    constructor() {
      this.id = "chessnut-ble";
      this.device = null;
      this.writeChar = null;
      this.fenChar = null;
      this.flipped = false;
      this.lastBytes = null;
      this.onPlacement = null;
      this.onStatus = null;
      this._onFen = (e) => {
        const dv = e.target.value;
        const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
        let slice = null;
        if (bytes.length >= 34 && bytes[0] === 0x01 && (bytes[1] === 0x24 || bytes[1] === 0x3d)) {
          slice = bytes.subarray(2, 34);
        } else if (bytes.length >= 32) {
          slice = bytes.subarray(0, 32);
        }
        if (slice) {
          this.lastBytes = new Uint8Array(slice);
          const pl = decodeChessnutPlacement(this.lastBytes, this.flipped);
          if (pl && this.onPlacement) this.onPlacement(pl);
        }
      };
    }

    async connect({ onPlacement, onStatus }) {
      if (!navigator.bluetooth) throw new Error("Web Bluetooth is not supported in this browser");
      await this.disconnect();
      this.onPlacement = onPlacement;
      this.onStatus = onStatus;
      const dev = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: "Chessnut" }],
        optionalServices: [CHESSNUT_FEN_SERVICE_UUID, CHESSNUT_OP_SERVICE_UUID],
      });
      this.device = dev;
      dev.addEventListener("gattserverdisconnected", () => {
        if (this.onStatus) {
          this.onStatus({ state: "disconnected", unexpected: true, detail: "Chessnut BLE disconnected" });
        }
      });
      const server = await dev.gatt.connect();
      const opSvc = await server.getPrimaryService(CHESSNUT_OP_SERVICE_UUID);
      this.writeChar = await opSvc.getCharacteristic(CHESSNUT_OP_WRITE_CHAR_UUID);
      const fenSvc = await server.getPrimaryService(CHESSNUT_FEN_SERVICE_UUID);
      this.fenChar = await fenSvc.getCharacteristic(CHESSNUT_FEN_CHAR_UUID);
      await this.fenChar.startNotifications();
      this.fenChar.addEventListener("characteristicvaluechanged", this._onFen);
      await this.writeChar.writeValue(CMD_REALTIME_MODE);
      onStatus({ state: "connected", detail: dev.name || "Chessnut BLE" });
    }

    setFlipped(flipped) {
      if (this.flipped === flipped) return;
      this.flipped = flipped;
      if (this.lastBytes && this.onPlacement) {
        const pl = decodeChessnutPlacement(this.lastBytes, this.flipped);
        if (pl) this.onPlacement(pl);
      }
    }

    setLeds(squares) {
      if (!this.writeChar) return;
      void this.writeChar.writeValue(encodeChessnutLeds(squares, this.flipped)).catch(() => {});
    }

    async disconnect() {
      if (this.fenChar) {
        try {
          this.fenChar.removeEventListener("characteristicvaluechanged", this._onFen);
          await this.fenChar.stopNotifications();
        } catch {}
        this.fenChar = null;
      }
      if (this.writeChar) {
        try { await this.writeChar.writeValue(encodeChessnutLeds([], this.flipped)); } catch {}
        this.writeChar = null;
      }
      if (this.device && this.device.gatt && this.device.gatt.connected) {
        try { this.device.gatt.disconnect(); } catch {}
      }
      this.device = null;
      this.lastBytes = null;
    }
  }

  // --- Reconciler + Nibbler Hub Integration ---
  const state = {
    adapter: null,
    status: { state: "disconnected", detail: "Not connected" },
    orientation: localStorage.getItem(STORAGE_ORIENT) || "auto", // "white" | "black" | "auto"
    soundEnabled: localStorage.getItem(STORAGE_SOUND) !== "false",
    disconnectSoundEnabled: localStorage.getItem(STORAGE_DISC_SOUND) !== "false",
    evoUrl:
      localStorage.getItem(STORAGE_EVO_URL) ||
      (window.location.protocol === "https:"
        ? `wss://${window.location.hostname}:8889`
        : "ws://127.0.0.1:8888"),
    lastPhysical: null,
    synced: false,
    debounceTimer: null,
    kingHintTimer: null,
    hintSquares: null,
    guideSquares: null,
    lastKnownFen: "",
  };

  function getEffectiveFlipped() {
    if (state.orientation === "white") return false;
    if (state.orientation === "black") return true;
    return typeof config !== "undefined" && Boolean(config.flip);
  }

  function getHubBoard() {
    if (typeof hub === "undefined" || !hub || !hub.tree || !hub.tree.node) return null;
    return hub.tree.node.board;
  }

  function getHubTopEngineMove() {
    try {
      if (typeof hub === "undefined" || !hub || !hub.tree || !hub.tree.node) return null;
      if (typeof SortedMoveInfo === "function") {
        const list = SortedMoveInfo(hub.tree.node);
        if (list && list.length > 0 && list[0].move) return list[0].move;
      }
    } catch {
      // ignore
    }
    return null;
  }

  let highlightedBoardTds = [];
  function setBoardOverlayHighlights(squares, tone) {
    for (const td of highlightedBoardTds) {
      td.classList.remove("web-eb-mismatch", "web-eb-from", "web-eb-to");
    }
    highlightedBoardTds = [];
    if (!squares || squares.length === 0) return;
    for (let i = 0; i < squares.length; i++) {
      const td = document.getElementById(`overlay_${squares[i]}`);
      if (!td) continue;
      const cls =
        tone === "guide"
          ? squares.length === 2 && i === 0
            ? "web-eb-from"
            : "web-eb-to"
          : "web-eb-mismatch";
      td.classList.add(cls);
      highlightedBoardTds.push(td);
    }
  }

  function refreshLeds() {
    if (!state.adapter || state.status.state !== "connected") {
      setBoardOverlayHighlights([], "guide");
      return;
    }
    if (state.hintSquares && state.hintSquares.length > 0) {
      state.adapter.setLeds(state.hintSquares, "guide");
      setBoardOverlayHighlights(state.hintSquares, "guide");
      return;
    }
    const board = getHubBoard();
    if (!board || !state.lastPhysical) return;
    const expected = placementFromFen(board.fen(true));
    if (state.lastPhysical === expected) {
      state.synced = true;
      state.guideSquares = null;
      state.adapter.setLeds([], "guide");
      setBoardOverlayHighlights([], "guide");
      updatePill();
      return;
    }
    if (state.guideSquares && state.guideSquares.length > 0) {
      state.adapter.setLeds(state.guideSquares, "guide");
      setBoardOverlayHighlights(state.guideSquares, "guide");
    } else {
      const diffs = diffSquares(state.lastPhysical, expected);
      state.adapter.setLeds(diffs, "mismatch");
      setBoardOverlayHighlights(diffs, "mismatch");
    }
    updatePill();
  }

  function clearKingHint() {
    if (state.kingHintTimer) {
      clearTimeout(state.kingHintTimer);
      state.kingHintTimer = null;
    }
    if (state.hintSquares) {
      state.hintSquares = null;
      refreshLeds();
    }
  }

  function checkKingLiftHint(physicalPlacement, expectedPlacement, activeColor) {
    const diffs = diffSquares(physicalPlacement, expectedPlacement);
    if (diffs.length !== 1) {
      clearKingHint();
      return;
    }
    const expArr = expandPlacement(expectedPlacement);
    const physArr = expandPlacement(physicalPlacement);
    if (!expArr || !physArr) return;
    const sq = diffs[0];
    const file = sq.charCodeAt(0) - 97;
    const rank = sq.charCodeAt(1) - 49;
    const idx = (7 - rank) * 8 + file;
    const kingChar = activeColor === "w" ? "K" : "k";
    if (expArr[idx] === kingChar && physArr[idx] === "") {
      if (!state.kingHintTimer && !state.hintSquares) {
        state.kingHintTimer = setTimeout(() => {
          state.kingHintTimer = null;
          const best = getHubTopEngineMove();
          if (best && best.length >= 4) {
            state.hintSquares = [best.slice(0, 2), best.slice(2, 4)];
            if (state.soundEnabled) playHintCue();
            refreshLeds();
          }
        }, 1000);
      }
    } else {
      clearKingHint();
    }
  }

  function getNodeGuideSquares(node) {
    if (!node || !node.move) return null;
    const uci =
      typeof node.move_old_format === "function" ? node.move_old_format() : node.move;
    if (typeof uci === "string" && uci.length >= 4) {
      return [uci.slice(0, 2), uci.slice(2, 4)];
    }
    return null;
  }

  function onSoftwarePositionChanged() {
    const board = getHubBoard();
    if (!board) return;
    const fen = placementFromFen(board.fen(true));
    if (fen === state.lastKnownFen) return;
    state.lastKnownFen = fen;
    clearKingHint();
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }

    if (state.lastPhysical && state.lastPhysical !== fen) {
      // Software board advanced (engine reply, UI click, tree nav) ahead of physical board:
      // enter guided-sync mode (synced = false) so stale physical board NEVER triggers a takeback!
      state.synced = false;
      const parent = hub.tree.node && hub.tree.node.parent;
      const parentFen = parent && parent.board ? placementFromFen(parent.board.fen(true)) : null;
      // Show single-move blue->green guide only when physical board is exactly 1 ply behind;
      // when multiple moves behind (e.g. self-play or jumping into a PGN), show full amber mismatch LEDs.
      state.guideSquares =
        parentFen && state.lastPhysical === parentFen ? getNodeGuideSquares(hub.tree.node) : null;
    } else if (state.lastPhysical === fen) {
      state.synced = true;
      state.guideSquares = null;
    }
    refreshLeds();
  }

  // Post-hook hub.position_changed (zero edits to upstream Nibbler files) for instant LED updates
  let hubHooked = false;
  function tryHookHub() {
    if (hubHooked || typeof hub === "undefined" || !hub || typeof hub.position_changed !== "function") {
      return;
    }
    hubHooked = true;
    const orig = hub.position_changed.bind(hub);
    hub.position_changed = function (...args) {
      const ret = orig(...args);
      try {
        onSoftwarePositionChanged();
      } catch {
        // ignore
      }
      return ret;
    };
  }
  tryHookHub();

  function reconcilePlacement(physicalPlacement) {
    state.lastPhysical = physicalPlacement;
    const board = getHubBoard();
    if (!board) return;
    const expected = placementFromFen(board.fen(true));

    if (physicalPlacement === expected) {
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.synced = true;
      state.guideSquares = null;
      state.lastKnownFen = expected;
      clearKingHint();
      refreshLeds();
      return;
    }

    if (!state.synced) {
      refreshLeds();
      return;
    }

    checkKingLiftHint(physicalPlacement, expected, board.active);

    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      if (!state.synced) return;
      const curBoard = getHubBoard();
      if (!curBoard || !state.lastPhysical) return;
      const curExpected = placementFromFen(curBoard.fen(true));
      if (state.lastPhysical === curExpected) return;

      // 1. Check legal moves from current position using Nibbler's own movegen + move()
      const legals = curBoard.movegen();
      for (const uci of legals) {
        const nextBoard = curBoard.move(uci);
        if (placementFromFen(nextBoard.fen(true)) === state.lastPhysical) {
          clearKingHint();
          state.guideSquares = null;
          // Set lastKnownFen BEFORE hub.move() so any synchronous follow-up (book move) is detected
          state.lastKnownFen = state.lastPhysical;
          hub.move(uci);
          if (state.soundEnabled) playMoveCue();
          onSoftwarePositionChanged();
          refreshLeds();
          return;
        }
      }

      // 2. Check takeback to parent position (only possible while synced === true!)
      const parent = hub.tree.node.parent;
      if (parent && parent.board && placementFromFen(parent.board.fen(true)) === state.lastPhysical) {
        clearKingHint();
        state.guideSquares = null;
        state.lastKnownFen = state.lastPhysical;
        hub.prev();
        onSoftwarePositionChanged();
        refreshLeds();
        return;
      }

      // 3. Otherwise show mismatch/guide LEDs
      refreshLeds();
    }, 120);
  }

  // Watch Nibbler board orientation & fallback position sync
  setInterval(() => {
    tryHookHub();
    if (!state.adapter || state.status.state !== "connected") return;
    state.adapter.setFlipped(getEffectiveFlipped());
    onSoftwarePositionChanged();
  }, 150);

  // --- UI: TopBar Pill + Popover ---
  const slot = document.getElementById("web-eboard-slot");
  if (!slot) return;

  const pill = document.createElement("button");
  pill.type = "button";
  pill.className = "web-pill";
  slot.append(pill);

  let popover = null;

  function updatePill() {
    const st = state.status;
    pill.className = "web-pill";
    if (st.state === "connected") {
      const board = getHubBoard();
      const expected = board ? placementFromFen(board.fen(true)) : "";
      const inSync = Boolean(state.synced && state.lastPhysical && expected && state.lastPhysical === expected);
      if (inSync) {
        pill.classList.add("connected");
        pill.innerHTML = `<span class="dot"></span><span>${st.detail || "E-Board"}</span>`;
      } else if (state.guideSquares && state.guideSquares.length === 2) {
        pill.classList.add("warning");
        pill.innerHTML = `<span class="dot"></span><span>Move ${state.guideSquares[0]}→${state.guideSquares[1]}</span>`;
      } else {
        const diffs = state.lastPhysical && expected ? diffSquares(state.lastPhysical, expected).length : 0;
        pill.classList.add("warning");
        pill.innerHTML = `<span class="dot"></span><span>${diffs > 0 ? `Sync board (${diffs})` : "Sync board…"}</span>`;
      }
    } else if (st.state === "connecting") {
      pill.classList.add("warning");
      pill.innerHTML = `<span class="dot"></span><span>Connecting…</span>`;
    } else if (st.unexpected) {
      pill.classList.add("error");
      pill.innerHTML = `<span class="dot"></span><span>E-Board Disconnected</span>`;
    } else {
      pill.innerHTML = `<span class="dot"></span><span>E-Board</span>`;
    }
  }

  function handleStatus(next) {
    state.status = next;
    if (next.state === "disconnected") {
      state.synced = false;
      state.lastPhysical = null;
      state.guideSquares = null;
      clearKingHint();
      setBoardOverlayHighlights([], "guide");
      if (next.unexpected) {
        if (state.soundEnabled && state.disconnectSoundEnabled) {
          playDisconnectCue();
        }
        showToast(next.detail || "E-Board disconnected", "error");
      }
    }
    updatePill();
    if (popover) renderPopover();
  }

  async function connectEvo(urlOverride) {
    const url = (urlOverride || state.evoUrl).trim();
    state.evoUrl = url;
    localStorage.setItem(STORAGE_EVO_URL, url);
    if (state.adapter) await state.adapter.disconnect();
    const adapter = new ChessnutEvoAdapter();
    adapter.setFlipped(getEffectiveFlipped());
    state.adapter = adapter;
    try {
      await adapter.connect(url, {
        onPlacement: reconcilePlacement,
        onStatus: handleStatus,
      });
      sessionStorage.setItem(SESSION_EVO_AUTO, url);
      showToast("Chessnut Evo connected", "success");
    } catch (err) {
      state.adapter = null;
      handleStatus({ state: "disconnected", detail: err.message || String(err) });
      showToast(err.message || String(err), "error");
    }
  }

  async function connectUsb() {
    sessionStorage.removeItem(SESSION_EVO_AUTO);
    if (state.adapter) await state.adapter.disconnect();
    const adapter = new ChessnutUsbAdapter();
    adapter.setFlipped(getEffectiveFlipped());
    state.adapter = adapter;
    try {
      await adapter.connect({ onPlacement: reconcilePlacement, onStatus: handleStatus });
      showToast("Chessnut USB connected", "success");
    } catch (err) {
      state.adapter = null;
      handleStatus({ state: "disconnected", detail: err.message || String(err) });
      showToast(err.message || String(err), "error");
    }
  }

  async function connectBle() {
    sessionStorage.removeItem(SESSION_EVO_AUTO);
    if (state.adapter) await state.adapter.disconnect();
    const adapter = new ChessnutBleAdapter();
    adapter.setFlipped(getEffectiveFlipped());
    state.adapter = adapter;
    try {
      await adapter.connect({ onPlacement: reconcilePlacement, onStatus: handleStatus });
      showToast("Chessnut BLE connected", "success");
    } catch (err) {
      state.adapter = null;
      handleStatus({ state: "disconnected", detail: err.message || String(err) });
      showToast(err.message || String(err), "error");
    }
  }

  async function disconnectAll() {
    sessionStorage.removeItem(SESSION_EVO_AUTO);
    if (state.adapter) {
      await state.adapter.disconnect();
      state.adapter = null;
    }
    handleStatus({ state: "disconnected", detail: "Disconnected" });
  }

  function renderPopover() {
    if (!popover) return;
    popover.innerHTML = "";

    const header = document.createElement("h3");
    header.innerHTML = `<span>Chessnut E-Board</span>`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "web-eboard-btn";
    closeBtn.textContent = "✕";
    closeBtn.onclick = closePopover;
    header.append(closeBtn);
    popover.append(header);

    const statusEl = document.createElement("div");
    statusEl.className = "web-eboard-status";
    statusEl.textContent =
      state.status.state === "connected"
        ? `Connected: ${state.status.detail} · ${state.synced ? "In sync" : "Place pieces to match board"}`
        : state.status.detail || "Not connected";
    popover.append(statusEl);

    // Evo WS row
    const evoRow = document.createElement("div");
    evoRow.className = "web-eboard-row";
    const evoInput = document.createElement("input");
    evoInput.className = "web-eboard-input";
    evoInput.value = state.evoUrl;
    evoInput.placeholder =
      window.location.protocol === "https:"
        ? `wss://${window.location.hostname}:8889`
        : "wss://myhost.tailnet.ts.net:8889";
    evoInput.oninput = () => {
      state.evoUrl = evoInput.value;
    };
    const evoBtn = document.createElement("button");
    evoBtn.type = "button";
    evoBtn.className = "web-eboard-btn primary";
    evoBtn.textContent = state.status.unexpected ? "Reconnect Evo" : "Connect Evo";
    evoBtn.onclick = () => void connectEvo(evoInput.value);
    evoRow.append(evoInput, evoBtn);
    popover.append(evoRow);

    // USB / BLE / Disconnect row
    const hwRow = document.createElement("div");
    hwRow.className = "web-eboard-row";
    const usbBtn = document.createElement("button");
    usbBtn.type = "button";
    usbBtn.className = "web-eboard-btn";
    usbBtn.textContent = "USB (WebHID)";
    usbBtn.onclick = () => void connectUsb();

    const bleBtn = document.createElement("button");
    bleBtn.type = "button";
    bleBtn.className = "web-eboard-btn";
    bleBtn.textContent = "Bluetooth";
    bleBtn.onclick = () => void connectBle();

    hwRow.append(usbBtn, bleBtn);
    if (state.status.state === "connected") {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "web-eboard-btn";
      clearBtn.textContent = "Clear LEDs";
      clearBtn.onclick = () => {
        if (state.adapter) state.adapter.setLeds([], "guide");
      };
      const discBtn = document.createElement("button");
      discBtn.type = "button";
      discBtn.className = "web-eboard-btn danger";
      discBtn.textContent = "Disconnect";
      discBtn.onclick = () => void disconnectAll();
      hwRow.append(clearBtn, discBtn);
    }
    popover.append(hwRow);

    // Physical board orientation (White / Black / Auto)
    const orientRow = document.createElement("div");
    orientRow.className = "web-eboard-row";
    const orientLbl = document.createElement("span");
    orientLbl.style.fontSize = "12px";
    orientLbl.style.color = "var(--web-muted)";
    orientLbl.textContent = "Board side:";
    const seg = document.createElement("div");
    seg.className = "web-eboard-seg";
    for (const opt of [
      { id: "white", label: "White" },
      { id: "black", label: "Black" },
      { id: "auto", label: "Auto" },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = opt.label;
      if (state.orientation === opt.id) b.classList.add("active");
      b.onclick = () => {
        state.orientation = opt.id;
        localStorage.setItem(STORAGE_ORIENT, opt.id);
        if (state.adapter) state.adapter.setFlipped(getEffectiveFlipped());
        renderPopover();
      };
      seg.append(b);
    }
    orientRow.append(orientLbl, seg);
    popover.append(orientRow);

    // Audio toggles (persisted in localStorage)
    const audioRow = document.createElement("div");
    audioRow.className = "web-eboard-row";
    audioRow.style.flexWrap = "wrap";
    audioRow.style.gap = "10px";

    const makeToggle = (labelText, checked, disabled, onChange) => {
      const lbl = document.createElement("label");
      lbl.style.display = "inline-flex";
      lbl.style.alignItems = "center";
      lbl.style.gap = "5px";
      lbl.style.fontSize = "12px";
      lbl.style.color = disabled ? "var(--web-muted)" : "var(--web-text)";
      lbl.style.opacity = disabled ? "0.55" : "1";
      lbl.style.cursor = disabled ? "not-allowed" : "pointer";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.disabled = disabled;
      cb.onchange = () => onChange(cb.checked);
      lbl.append(cb, document.createTextNode(labelText));
      return lbl;
    };

    audioRow.append(
      makeToggle("Audio cues", state.soundEnabled, false, (val) => {
        state.soundEnabled = val;
        localStorage.setItem(STORAGE_SOUND, String(val));
        renderPopover();
      }),
      makeToggle("Disconnect alert sound", state.disconnectSoundEnabled, !state.soundEnabled, (val) => {
        state.disconnectSoundEnabled = val;
        localStorage.setItem(STORAGE_DISC_SOUND, String(val));
        renderPopover();
      }),
    );
    popover.append(audioRow);

    const tip = document.createElement("div");
    tip.className = "web-eboard-status";
    tip.textContent = "Tip: Lift your King for 1s to light up the top engine move on LEDs.";
    popover.append(tip);
  }

  function closePopover() {
    if (popover) {
      popover.remove();
      popover = null;
    }
  }

  pill.onclick = (e) => {
    e.stopPropagation();
    if (popover) {
      closePopover();
    } else {
      popover = document.createElement("div");
      popover.className = "web-eboard-popover";
      popover.onclick = (ev) => ev.stopPropagation();
      renderPopover();
      document.body.append(popover);
    }
  };

  document.addEventListener("click", closePopover);
  updatePill();

  // Auto-reconnect Evo across page reloads if previously connected in this tab
  const savedSessionEvo = sessionStorage.getItem(SESSION_EVO_AUTO);
  if (savedSessionEvo) {
    setTimeout(() => {
      void connectEvo(savedSessionEvo);
    }, 400);
  }
})();
