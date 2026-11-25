import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "../config/loadConfig";

export const ADMIN_COOKIE = "review_agent_admin";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Constant-time token comparison. A plain `===` leaks how many leading characters matched
 * via timing, which is enough to recover a token byte by byte. Both sides are hashed first
 * so differing lengths compare safely without revealing the expected length.
 */
export function tokensMatch(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

/** Minimal cookie header parser -- avoids pulling in cookie-parser for one value. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Browser sessions carry a signed, expiring ticket -- never the admin token itself -- so a
 * leaked cookie expires on its own and cannot be replayed as the master credential.
 * Rotating ADMIN_TOKEN invalidates every outstanding session.
 */
function sessionKey(adminToken: string): Buffer {
  return crypto.createHash("sha256").update(`admin-session:v1:${adminToken}`, "utf8").digest();
}

export function createSession(adminToken: string, now = Date.now()): string {
  const expires = String(now + SESSION_TTL_MS);
  const nonce = crypto.randomBytes(12).toString("base64url");
  const mac = crypto.createHmac("sha256", sessionKey(adminToken)).update(`${expires}.${nonce}`).digest("base64url");
  return `v1.${expires}.${nonce}.${mac}`;
}

export function verifySession(value: string, adminToken: string, now = Date.now()): boolean {
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  const [, expires, nonce, mac] = parts;
  const expected = crypto.createHmac("sha256", sessionKey(adminToken)).update(`${expires}.${nonce}`).digest();
  const provided = Buffer.from(mac, "base64url");
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return false;
  const expiry = Number(expires);
  return Number.isFinite(expiry) && expiry > now;
}

export type AuthSource = "header" | "cookie" | "query";

/** Returns how the request authenticated, or null if it did not. */
export function authenticate(req: Request, config: AppConfig): AuthSource | null {
  const header = req.get("authorization");
  if (header?.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    return token && tokensMatch(token, config.adminToken) ? "header" : null;
  }

  const cookie = parseCookies(req.headers.cookie)[ADMIN_COOKIE];
  if (cookie && verifySession(cookie, config.adminToken)) return "cookie";

  const queryToken = req.query.token;
  if (typeof queryToken === "string" && queryToken.length > 0 && tokensMatch(queryToken, config.adminToken)) {
    return "query";
  }
  return null;
}

export function setAdminCookie(req: Request, res: Response, value: string, maxAge = SESSION_TTL_MS): void {
  res.cookie(ADMIN_COOKIE, value, {
    httpOnly: true,
    sameSite: "strict",
    // Secure whenever the request itself arrived over TLS (directly, or via a trusted
    // proxy). Pinning it to NODE_ENV made a plain-HTTP deployment's login loop forever.
    secure: req.secure,
    maxAge,
    path: "/admin",
  });
}

export function clearAdminCookie(req: Request, res: Response): void {
  res.clearCookie(ADMIN_COOKIE, { httpOnly: true, sameSite: "strict", secure: req.secure, path: "/admin" });
}

/**
 * Defence in depth for cookie-authenticated form posts: SameSite=Strict already keeps the
 * cookie off cross-site requests, and this rejects any state change whose Origin (or
 * Referer) names another site.
 */
function sameOrigin(req: Request): boolean {
  const origin = req.get("origin") ?? req.get("referer");
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = [req.get("host")];
  if (req.app.get("trust proxy")) hosts.push(req.get("x-forwarded-host")?.split(",")[0]?.trim());
  return hosts.some((host) => host !== undefined && host === originHost);
}

/**
 * Gate for the admin API and dashboard.
 *
 * A token supplied in the query string is accepted once to bootstrap a browser session,
 * then exchanged for a signed HttpOnly SameSite=Strict session cookie and redirected away,
 * so the secret stops appearing in browser history, referrer headers, and access logs.
 */
export function requireAdmin(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const source = authenticate(req, config);

    if (!source) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="review-agent-admin"');
      res.status(401);
      if (req.accepts(["html", "json"]) === "html") {
        res.type("html").send(
          "<!doctype html><meta charset=utf-8><title>Unauthorized</title>" +
            "<p>Unauthorized. Append <code>?token=YOUR_ADMIN_TOKEN</code> to this URL.</p>"
        );
      } else {
        res.json({ error: "Unauthorized" });
      }
      return;
    }

    if (source === "query") {
      if (req.method !== "GET") {
        res.status(401).json({ error: "Send the admin token in the Authorization header" });
        return;
      }
      setAdminCookie(req, res, createSession(config.adminToken));
      const url = new URL(req.originalUrl, "http://placeholder.invalid");
      url.searchParams.delete("token");
      res.redirect(302, url.pathname + (url.search || ""));
      return;
    }

    if (source === "cookie" && req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) {
      res.status(403).json({ error: "Cross-origin request rejected" });
      return;
    }

    next();
  };
}
