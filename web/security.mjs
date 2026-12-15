import crypto from "node:crypto";

export function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function constantTimeEq(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function parseAuthority(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s || /[\s/?#@]/.test(s)) return null;

  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close <= 1) return null;
    const hostOnly = s.slice(1, close);
    if (close + 1 < s.length) {
      const rest = s.slice(close + 1);
      if (!rest.startsWith(":")) return null;
      const port = rest.slice(1);
      if (!port || !/^\d+$/.test(port)) return null;
    }
    return { hostOnly, authority: s };
  }

  const colon = s.indexOf(":");
  if (colon === -1) return { hostOnly: s, authority: s };
  if (colon === 0 || colon + 1 >= s.length || s.slice(colon + 1).includes(":")) return null;
  const port = s.slice(colon + 1);
  if (!/^\d+$/.test(port)) return null;
  return { hostOnly: s.slice(0, colon), authority: s };
}

export function parseOrigin(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  let scheme;
  let rest;
  if (s.startsWith("http://")) {
    scheme = "http://";
    rest = s.slice(7);
  } else if (s.startsWith("https://")) {
    scheme = "https://";
    rest = s.slice(8);
  } else {
    return null;
  }
  const auth = parseAuthority(rest);
  if (!auth) return null;
  return { normalized: `${scheme}${auth.authority}`, auth };
}

function isLoopbackName(hostOnly) {
  return hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "::1";
}

export class SecurityGuard {
  constructor({ host = "127.0.0.1", allowedHosts = [], allowedOrigins = [], authToken = "" }) {
    this.allowedHosts = [];
    this.allowedOrigins = [];
    this.authToken = authToken || "";

    const addHost = (h) => {
      const parsed = parseAuthority(h);
      if (!parsed) return;
      if (!this.allowedHosts.includes(parsed.authority)) {
        this.allowedHosts.push(parsed.authority);
      }
      if (!this.allowedHosts.includes(parsed.hostOnly)) {
        this.allowedHosts.push(parsed.hostOnly);
      }
    };

    if (host && host !== "0.0.0.0" && host !== "::") {
      addHost(host);
    }
    for (const h of allowedHosts) addHost(h);

    for (const o of allowedOrigins) {
      const parsed = parseOrigin(o);
      if (parsed && !this.allowedOrigins.includes(parsed.normalized)) {
        this.allowedOrigins.push(parsed.normalized);
        addHost(parsed.auth.authority);
      }
    }
  }

  isAllowedHost(hostHeader) {
    const parsed = parseAuthority(hostHeader);
    if (!parsed) return false;
    if (isLoopbackName(parsed.hostOnly)) return true;
    return (
      this.allowedHosts.includes(parsed.authority) ||
      this.allowedHosts.includes(parsed.hostOnly)
    );
  }

  isAllowedOrigin(originHeader, hostHeader) {
    const origin = parseOrigin(originHeader);
    if (!origin) return false;
    if (this.allowedOrigins.includes(origin.normalized)) return true;
    if (isLoopbackName(origin.auth.hostOnly)) return true;
    const reqHost = parseAuthority(hostHeader);
    if (!reqHost) return false;
    return (
      origin.auth.authority === reqHost.authority ||
      origin.auth.hostOnly === reqHost.hostOnly
    );
  }

  hasValidToken(method, pathname, searchParams, headers) {
    if (!this.authToken) return true;

    const headerTok = headers["x-session-token"];
    if (typeof headerTok === "string" && constantTimeEq(headerTok.trim(), this.authToken)) {
      return true;
    }

    const authHeader = headers["authorization"];
    if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
      const tok = authHeader.slice(7).trim();
      if (constantTimeEq(tok, this.authToken)) return true;
    }

    // Query token allowed only for GET /api/events (EventSource) and GET /api/asset (<img/download>).
    if (method === "GET" && (pathname === "/api/events" || pathname === "/api/asset")) {
      const qTok = searchParams.get("token");
      if (qTok && constantTimeEq(qTok, this.authToken)) return true;
    }

    return false;
  }

  checkRequest(method, pathname, searchParams, headers) {
    const isApi = pathname.startsWith("/api/");
    const hostHeader = headers["host"];
    if (!hostHeader || !this.isAllowedHost(hostHeader)) {
      return { ok: false, status: 403, error: "Forbidden Host header" };
    }

    const originHeader = headers["origin"];
    const originInAllowlist =
      typeof originHeader === "string" &&
      (() => {
        const p = parseOrigin(originHeader);
        return p ? this.allowedOrigins.includes(p.normalized) : false;
      })();

    const sfs = headers["sec-fetch-site"];
    if (typeof sfs === "string" && sfs.trim().toLowerCase() === "cross-site" && !originInAllowlist) {
      const mode = String(headers["sec-fetch-mode"] || "").trim().toLowerCase();
      const dest = String(headers["sec-fetch-dest"] || "").trim().toLowerCase();
      const isTopLevelDocNav = !isApi && method === "GET" && mode === "navigate" && dest === "document";
      if (!isTopLevelDocNav) {
        return { ok: false, status: 403, error: "Cross-site request blocked" };
      }
    }

    if (typeof originHeader === "string" && !this.isAllowedOrigin(originHeader, hostHeader)) {
      return { ok: false, status: 403, error: "Forbidden Origin header" };
    }

    if (isApi) {
      if (method === "GET" && pathname === "/api/health") {
        return { ok: true };
      }
      if (!this.hasValidToken(method, pathname, searchParams, headers)) {
        return { ok: false, status: 403, error: "Missing or invalid session token" };
      }
    }

    return { ok: true };
  }
}

export function applySecurityHeaders(res) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
}
