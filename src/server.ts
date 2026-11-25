import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import path from "node:path";
import { resolveAgentIdentity } from "./agent/identity";
import { createAdminRouter } from "./admin";
import type { AppConfig } from "./config/loadConfig";
import { createIngestionRouter } from "./ingestion";
import { appRoot } from "./paths";
import { getShowcaseFeed } from "./routing/showcase";

export function createServer(config: AppConfig): Express {
  const app = express();

  // Trust exactly as many proxy hops as the deployment declares. The default of 0 takes
  // the client IP from the socket: trusting X-Forwarded-For with no proxy in front would
  // let any client pick its own IP and walk straight past the rate limiter.
  app.set("trust proxy", config.trustProxyHops);
  app.disable("x-powered-by");

  app.use(
    helmet({
      // The dashboard is server-rendered with a single inline <style> block and no scripts.
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'"],
          // https: so a configured agent.avatarUrl renders in the dashboard too.
          imgSrc: ["'self'", "data:", "https:"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      // Only the widget assets and public endpoints are meant to be loaded cross-origin.
      crossOriginResourcePolicy: { policy: "same-origin" },
    })
  );

  /**
   * The widgets run on the client's own website, so those public endpoints are
   * cross-origin by design. Origins are allowlisted from config: an empty list means
   * same-origin only, never "*", so a deployment cannot accidentally expose itself.
   */
  const allowed = new Set(config.client.allowedOrigins);
  const corsMiddleware = cors({
    origin(origin, callback) {
      if (!origin || allowed.has(origin) || allowed.has("*")) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ["GET", "POST"],
    maxAge: 600,
  });
  const crossOriginResource = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  };

  app.use(express.json({ limit: "64kb" }));
  app.use(express.urlencoded({ extended: false, limit: "64kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use(["/agent", "/reviews", "/showcase"], crossOriginResource, corsMiddleware);

  // The demo page submits real, billable reviews, so it only exists when the public
  // review form is actually enabled.
  app.get("/widget/demo.html", (req, res, next) => {
    if (!config.client.intake.allowPublicSubmissions) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  });
  app.use(
    "/widget",
    crossOriginResource,
    corsMiddleware,
    express.static(path.join(appRoot(), "src", "widget"), {
      maxAge: "1h",
      index: false,
      dotfiles: "ignore",
    })
  );

  app.use("/", createIngestionRouter(config));

  // Public identity for the widgets: who the reply is shown as.
  app.get("/agent", (_req, res) => {
    res.json(resolveAgentIdentity(config.client));
  });

  app.get("/showcase", (req, res) => {
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    res.json(getShowcaseFeed(limit));
  });

  app.use("/admin", createAdminRouter(config));

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // Final error handler: log the detail server-side, return an opaque message so internal
  // paths and stack traces never reach a client. Body-parser rejections (oversized or
  // malformed payloads) carry their own 4xx status and are the client's fault, so those
  // are passed through rather than masked as a server error.
  app.use((error: Error & { status?: number; statusCode?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = error.status ?? error.statusCode ?? 500;

    if (status >= 500) {
      console.error("Unhandled error:", error);
    }
    if (res.headersSent) return;

    res.status(status).json({
      error:
        status === 413
          ? "Payload too large"
          : status >= 500
            ? "Internal server error"
            : "Invalid request",
    });
  });

  return app;
}
