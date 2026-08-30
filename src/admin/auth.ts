import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "../config/loadConfig";

export const ADMIN_COOKIE = "review_agent_admin";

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

export interface ExtractedToken {
  token: string;
  source: "header" | "cookie" | "query";
}

export function extractToken(req: Request): ExtractedToken | null {
  const header = req.get("authorization");
  if (header?.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return { token, source: "header" };
  }

  const cookies = parseCookies(req.headers.cookie);
  if (cookies[ADMIN_COOKIE]) {
    return { token: cookies[ADMIN_COOKIE], source: "cookie" };
  }

  const queryToken = req.query.token;
  if (typeof queryToken === "string" && queryToken.length > 0) {
    return { token: queryToken, source: "query" };
  }

  return null;
}

export function setAdminCookie(res: Response, token: string): void {
  res.cookie(ADMIN_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    // Only send over TLS in production; a local HTTP deployment would never receive it otherwise.
    secure: process.env.NODE_ENV === "production",
    maxAge: 12 * 60 * 60 * 1000,
    path: "/admin",
  });
}

/**
 * Gate for the admin API and dashboard.
 *
 * A token supplied in the query string is accepted once to bootstrap a browser session,
 * then exchanged for an HttpOnly SameSite=Strict cookie and redirected away, so the secret
 * stops appearing in browser history, referrer headers, and access logs. SameSite=Strict is
 * what keeps the cookie from being usable for cross-site request forgery on the POST routes.
 */
export function requireAdmin(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const extracted = extractToken(req);

    if (!extracted || !tokensMatch(extracted.token, config.adminToken)) {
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

    if (extracted.source === "query" && req.method === "GET") {
      setAdminCookie(res, extracted.token);
      const url = new URL(req.originalUrl, "http://placeholder.invalid");
      url.searchParams.delete("token");
      res.redirect(302, url.pathname + (url.search || ""));
      return;
    }

    next();
  };
}
