# AI Review Response Agent

A self-hosted agent that replies to your customer reviews.

**You already collect the reviews.** Send them to this agent and it writes a **personalized**
public reply, hands it back to your system, and routes the review onward — low ratings to your
internal feedback inbox, high ratings to a showcase feed for your website.

Collecting reviews stays your job. An optional embeddable review form is included, for sites
that have no form of their own.

Think of the reply bots on the Play Store or App Store, except you run it yourself, on your own
infrastructure, with your own LLM key.

![Pipeline map](Pipeline%20Map.png)

---

## What makes a reply "personalized"

The whole point is that replies are not star-rating boilerplate. If a reviewer writes *"the fuse
burnt out after two days"*, the reply talks about the fuse burning out — not "we're sorry you had a
bad experience."

This is enforced, not just requested. Every generated reply is checked before it is allowed out:

| Check | What it blocks |
| --- | --- |
| Personalization | Replies that don't reference what the review actually said |
| Compensation | Refunds, discounts, credits, vouchers, free replacements |
| Competitors | Any competitor named in `client.config.json` |
| Liability | "our fault", "defective product", admissions of negligence |
| Roadmap / pricing | Release dates, "coming soon", specific prices |
| Personal data | Emails, phone numbers, order/account IDs other than your public contact |
| Sign-off | If you configure `agent.signature`, every reply must end with it (off by default) |
| Substance | One-word brush-offs; ≤3★ replies too thin to name the problem |
| Contact channel | ≤3★ replies that give the reviewer nowhere to follow up |

A failing draft is sent back to the model **with the specific reasons**, and regenerated (up to
`llm.maxAttempts`). If it still fails, the reply is **never auto-posted** — it is held as
`needs_review`, the team is emailed, and nothing is returned to the reviewer's browser. A human can
then edit it (the edit is re-checked), reject it, or approve it as-is — which for a failing draft
requires an explicit, recorded override.

The checks are pattern-based. They reliably stop the common phrasings, but a determined paraphrase
("we'll send you a new one") can get past them, so turn on `automation.requireApproval` if every
reply must be seen by a person.

---

## Quick start (Docker)

```bash
cp client.config.example.json client.config.json   # edit for your company
cp .env.example .env                               # add LLM_API_KEY, ADMIN_TOKEN, INTAKE_API_KEYS
docker compose up -d
```

Then open `http://localhost:3000/admin?token=YOUR_ADMIN_TOKEN`.

The compose file binds to `127.0.0.1` only. For public traffic, put a TLS-terminating reverse proxy
(nginx, Caddy, a cloud load balancer) in front and set `TRUST_PROXY_HOPS=1` — see
[Deployment](#deployment).

## Quick start (local)

```bash
npm install
cp client.config.example.json client.config.json
cp .env.example .env
npm run build && npm start      # or: npm run dev
```

Requires **Node 24+** (LTS). It uses Node's built-in `node:sqlite`, so there is no native module to
compile and no build tools are needed on any platform.

---

## Configuration

Two files, split by sensitivity.

### `client.config.json` — behaviour (safe to commit if you want)

See [`client.config.example.json`](client.config.example.json) for a complete example.

| Field | Meaning |
| --- | --- |
| `productName`, `tone` | How the agent talks about you. |
| `publicContactChannel` | Shown **publicly** in replies. Kept separate from `feedbackPortal.email` on purpose — the validator blocks the internal inbox from ever appearing in a reply. |
| `feedbackPortal.email` | **Internal** inbox that receives low-rated reviews, escalations, and held replies. |
| `competitors` | Names the reply may never mention. |
| `llm.provider` | `anthropic` or `openai`. |
| `llm.model` | Model id, e.g. `claude-sonnet-5`. |
| `llm.baseUrl` | Optional. Point at any OpenAI-compatible gateway (LiteLLM, Azure, a local model). |
| `llm.maxAttempts` | Drafts per review (first draft + regenerations), 1–5. Default 3. |
| `llm.maxTokens` | Output cap per draft. Default 2048 — leaves room for models that think first. A draft cut off by this limit is treated as a failure, never posted half-finished. |
| `llm.effort` | Anthropic only, optional: `low` … `max`. `low` suits short replies and keeps cost down. |
| `llm.temperature` | Optional. **Not sent unless set** — current Claude models reject sampling parameters. |
| `llm.timeoutMs`, `llm.maxRetries` | Per-call provider timeout (default 60 s) and SDK retries on 429/5xx (default 1). |
| `automation.requireApproval` | Per-tier (`high`/`low`) human approval gate. **Off by default** — auto-post is the intended behaviour. |
| `showcase.requireApproval` | Require approval before a review appears on your website. |
| `showcase.autoPublishMinRating` | Lowest rating eligible for the showcase. Default 4. |
| `intake.allowPublicSubmissions` | Enable the anonymous browser review form. **Off by default.** See [Embedding the widgets](#embedding-the-widgets). |
| `integration.mode` | `sync` (reply in the HTTP response) or `async` (202 + callback). |
| `integration.callbackUrl` | Where finished replies are POSTed. http(s) only. |
| `integration.callbackRetries` | Retries after the first callback attempt, with exponential backoff. Default 4. |
| `agent.*` | Display identity for replies: `displayName`, `avatarUrl`, `avatarInitials`, `avatarColor`, `showBotBadge`, `botBadgeText`, `signature`. |
| `allowedOrigins` | Sites allowed to call the API from a browser. Empty = same-origin only. |

### `.env` — secrets and deployment settings (never commit)

| Variable | Required | Meaning |
| --- | --- | --- |
| `LLM_API_KEY` | yes¹ | Key for your provider. |
| `ADMIN_TOKEN` | yes | Protects `/admin`. Min 24 chars: `openssl rand -hex 32`. |
| `INTAKE_API_KEYS` | yes² | Comma-separated keys your system uses to POST reviews. Min 24 chars each. |
| `CALLBACK_SECRET` | no | Signs outbound callbacks with HMAC-SHA256. |
| `SMTP_HOST`, `SMTP_PORT` | no | Mail server for the feedback inbox. Unset = emails are logged, not sent. |
| `SMTP_USER`, `SMTP_PASS` | no | Both or neither (neither = unauthenticated relay). |
| `SMTP_FROM` | no | Sender address. |
| `TRUST_PROXY_HOPS` | no | Reverse proxies in front of the service. Default **0**. See [Deployment](#deployment). |
| `INGEST_RATE_LIMIT` | no | Anonymous submissions per IP per 15 min. Default 20. |
| `INGEST_TRUSTED_RATE_LIMIT` | no | Authenticated submissions per API key per 15 min. Default 600. |
| `WORKER_POLL_MS`, `RETRY_BASE_MS` | no | Background retry loop interval (15 s) and first retry delay (30 s, doubling). |
| `PORT`, `DB_PATH`, `CLIENT_CONFIG_PATH`, `PROMPTS_DIR` | no | Paths and port. Relative defaults resolve from the project root, not the working directory. |

¹ Not needed when `llm.baseUrl` points at a self-hosted endpoint.
² Unless `intake.allowPublicSubmissions` is on. The service refuses to start with neither.

Every numeric setting is validated at startup; a typo stops the service with a clear message
instead of silently becoming `NaN`.

---

## How a review flows through

```
[Your system: POST /reviews + API key]      [Optional public review form]
        │                                              │
        └──────────────────────┬───────────────────────┘
                               ▼
        [Classify: rating tier + escalation scan]
                               ▼
        [Generate reply ⇄ validate  ← regenerates with feedback on failure]
                               │
        ├── passed ────────► posted   (or held, if the approval gate is on)
        └── failed ────────► needs_review — NOT posted
                               │
          stored together with its notifications (one transaction)
                               ▼
                    [Outbox → email + callback, retried in the background]
                               │
     ┌─────────────────────────┴────────────────────────┐
     ▼                                                  ▼
 ≤3★ → feedback inbox                     4-5★ → showcase feed → your website
     │                                       (public-form reviews wait for approval)
     └── escalation-flagged → priority email, at ANY rating
```

**Escalation triggers** (legal threat, named employee, cancellation/competitor threat, billing
dispute) always page a human — even on a 5-star review — while the normal reply still goes out.
The detector is a tuned heuristic: it is regression-tested against both real escalations and
everyday phrasing that must *not* page anyone.

---

## Sending reviews in

Your system POSTs each review with one of its `INTAKE_API_KEYS`; the agent replies.

```bash
curl -X POST https://reviews.yourcompany.com/reviews \
  -H "authorization: Bearer $INTAKE_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
        "externalId": "shopify-review-9931",
        "reviewerName": "Jamie",
        "rating": 2,
        "text": "The fuse burnt out after two days."
      }'
```

`X-Api-Key: <key>` works as well as the `Authorization` header.

`externalId` is your own review id. It comes back on every response and callback so you can
attach the reply to the right record, and it makes intake **idempotent**:

| Situation | Response |
| --- | --- |
| First submission | `201` (sync) or `202` (async) |
| Retry after it finished | `200` with the stored reply and `"duplicate": true` |
| Retry while still queued (async) | `202` with `"duplicate": true` |
| Retry while the first is still generating (sync) | `409` + `Retry-After` — retry shortly |

Either way you get one review, one LLM bill, and one reply.

### Getting the reply back

**Synchronous** (default) — the reply is in the response, but you wait through generation:

```json
{ "id": 41, "externalId": "shopify-review-9931", "status": "posted",
  "reply": "We're sorry the fuse burnt out…", "agent": { "displayName": "Acme Widgets - Response Agent", … } }
```

A held reply comes back as `"reply": null`. Emails and callbacks never delay this response — they
are delivered in the background.

**Asynchronous** (`integration.mode: "async"`) — returns **202** at once and POSTs the finished
reply to `integration.callbackUrl`. Use it when a slow response would hurt: a customer waiting on a
form, a platform webhook with a short timeout (Shopify's is 5 s; generation with one guardrail retry
was measured at ~5 s), or a bulk import.

Accepted reviews are written to a durable queue **before** the 202 is returned. A failed attempt
(say, the provider is down) is retried by the background worker with exponential backoff — no
restart needed — and after 5 attempts the item is **parked** and shown under *Stuck work* in the
dashboard with a Retry button.

### Callbacks

```json
{ "eventId": "8f0c…", "event": "reply.posted", "createdAt": "2026-11-24T16:44:00.000Z",
  "review": { "id": 41, "externalId": "shopify-review-9931", "rating": 2, … },
  "reply":  { "status": "posted", "text": "We're sorry the fuse burnt out…", "agent": { … } },
  "escalation": { "flagged": false, "reasons": [] } }
```

| Event | When |
| --- | --- |
| `reply.posted` | A reply was auto-posted, or a human approved/edited a held one |
| `reply.held` | The reply is waiting for a human; `reply.text` is `null` |
| `reply.rejected` | A human rejected a held reply or retracted a posted one; `reply.text` is `null` |

A review that is held and later approved produces `reply.held` and then `reply.posted`. Retries of
the same event reuse its `eventId`, so deduplicate on it.

Set `CALLBACK_SECRET` and each delivery carries `x-review-agent-signature: sha256=…`, an HMAC over
the exact body. Verify it before trusting the payload:

```js
const expected = "sha256=" + crypto.createHmac("sha256", SECRET).update(rawBody).digest("hex");
const ok = signature.length === expected.length &&
  crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
```

Respond with any 2xx. Anything else, a timeout (10 s), or a redirect counts as a failure and is
retried with backoff up to `callbackRetries` times; a final failure shows as `callback: failed` in
the dashboard with a *Resend callback* button.

> The callback URL is read from config only, never from a request body — otherwise anyone could
> point the agent at internal addresses.

---

## Customising the reply instructions

The instructions sent to the model are plain Markdown files in `prompts/`, not strings buried in
the source:

```
prompts/system.md   voice, tier rules, hard constraints
prompts/user.md     how a single review is presented
prompts/retry.md    the feedback sent when a draft fails a check
```

Edit them to change tone or wording, or point `PROMPTS_DIR` at your own directory. No rebuild, no
TypeScript. Placeholders like `{{productName}}` and `{{publicContactChannel}}` are filled from your
config; an unrecognised placeholder is left visible rather than silently blanked, so a typo shows up
instead of quietly deleting a rule.

The tier rules and hard constraints themselves live as structured data in
`src/generation/policy.ts`, so the same list drives both the instructions and the docs.

**Editing a template cannot weaken the guardrails.** Templates are guidance; enforcement is separate
and runs against the model's output in `src/generation/validation.ts`. Delete the no-refunds line
from the template and a refund promise is still blocked — there is a test asserting every
enforceable constraint keeps a matching validator.

---

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/reviews` | intake API key (or none, if the public form is enabled) | Hand the agent a review |
| `GET` | `/agent` | public | The agent's display identity for rendering a reply |
| `GET` | `/showcase?limit=` | public | Published reviews for your website (max 100) |
| `GET` | `/widget/*.js` | public | Embeddable widgets |
| `GET` | `/health` | public | Liveness probe |
| `GET` | `/admin` | admin | Dashboard |
| `POST` | `/admin/logout` | admin | End the browser session |
| `GET` | `/admin/stats` | admin | Counts, average rating, queue and delivery health |
| `GET` | `/admin/reviews?status=pending\|escalated` | admin | List reviews |
| `GET` | `/admin/reviews/:id` | admin | One review with its decision history and deliveries |
| `POST` | `/admin/reviews/:id/approve` | admin | Post a held reply. A draft that fails the checks needs `{"override": true}` |
| `POST` | `/admin/reviews/:id/reply` | admin | Edit a held reply and post it (re-validated; `override` to force) |
| `POST` | `/admin/reviews/:id/reject` | admin | Reject a held reply, or retract a posted one |
| `POST` | `/admin/reviews/:id/showcase` | admin | `{"action": "publish" \| "exclude"}` for the website feed |
| `POST` | `/admin/reviews/:id/callback` | admin | Re-send the review's current state to your callback |
| `GET` | `/admin/queue` | admin | Queued and parked async reviews, failed deliveries |
| `POST` | `/admin/queue/:id/retry` | admin | Retry a parked async review |
| `POST` | `/admin/deliveries/:id/retry` | admin | Retry a failed email or callback |

Admin API state changes return `409` when the reply's status does not allow the action (approving
a rejected reply, say) and `422` when a draft fails the checks without `override`. Every human
decision is recorded with whether checks were overridden.

**Admin auth:** `Authorization: Bearer $ADMIN_TOKEN`, or visit `/admin?token=...` once in a browser.
The token is exchanged for a signed, 12-hour session cookie (`HttpOnly; SameSite=Strict`, `Secure`
over HTTPS) and stripped from the URL. The cookie never contains the token itself; rotating
`ADMIN_TOKEN` signs out every session. Serve `/admin` over HTTPS in production.

---

## Embedding the widgets

```html
<!-- Show off published reviews -->
<div id="review-showcase"></div>
<script src="https://reviews.yourcompany.com/widget/showcase.js"
        data-target="#review-showcase" data-limit="6"></script>

<!-- Collect reviews (requires intake.allowPublicSubmissions) -->
<div id="review-widget"></div>
<script src="https://reviews.yourcompany.com/widget/review-form.js"
        data-target="#review-widget"></script>
```

Add your site to `allowedOrigins` or the browser will block the calls.

The review form runs in visitors' browsers, so it cannot hold an API key. Enabling it
(`intake.allowPublicSubmissions: true`) opens an anonymous intake path with deliberate limits:

- rate limited per IP (`INGEST_RATE_LIMIT`);
- may not set `externalId`, so strangers cannot claim your system's review ids;
- answered automatically, but **never auto-published** to the showcase — a human approves
  public-form reviews before they appear on your website;
- tagged `public form` in the dashboard and emails.

A live demo of both widgets is served at `/widget/demo.html` while the public form is enabled.

---

## Deployment

- **TLS and proxies.** Terminate TLS in a reverse proxy and set `TRUST_PROXY_HOPS` to the number of
  proxies. Leave it at `0` when clients connect directly: a non-zero value with no proxy lets any
  client forge `X-Forwarded-For` and walk past the rate limiter.
- **One instance.** State lives in a single SQLite file (`DB_PATH`, WAL mode). Run one instance
  per database; the in-process duplicate guard and background worker assume it.
- **Backups.** Back up the `review-data` volume (or `DB_PATH`). `sqlite3 reviews.db ".backup out.db"`
  takes a consistent copy while running.
- **Shutdown.** `SIGTERM` stops accepting requests, lets the background worker finish its pass
  (up to 10 s), and closes the database. Anything unfinished stays queued and resumes on boot.
- **Monitoring.** `GET /health` for liveness; `GET /admin/stats` exposes `needsReview`, `queued`,
  `parked`, and `failedDeliveries` for alerting.
- **Data retention.** Reviews (including reviewer names) are kept until you delete them. If your
  privacy policy requires a retention window, schedule a `DELETE FROM reviews WHERE created_at < …`.

---

## Security notes

- **Intake authentication.** Server-to-server intake requires an API key, compared in constant
  time. Anonymous intake exists only when you enable the public form, with the limits above.
- **Prompt injection.** Review text is untrusted. Angle brackets and invisible/bidi characters are
  neutralized so a review cannot forge the `<review>` delimiter, and the output validator runs
  regardless — an end-to-end test drives a fully "compromised" model and asserts the refund promise
  it produces is held, not published.
- **XSS.** The admin dashboard escapes all review text; the widgets build DOM nodes with
  `textContent` rather than `innerHTML`. A strict CSP is set on every response.
- **CSRF.** Admin cookies are `SameSite=Strict`, and cookie-authenticated state changes from another
  origin are rejected.
- **Rate limiting.** Per IP for anonymous intake, per API key for your system.
- **SSRF.** The callback URL comes from config only, must be http(s), and redirects are not followed.
- **Mail header injection.** Reviewer text is stripped of CR/LF before it reaches a subject line.
- Helmet security headers, a 64 kB body cap, and opaque 5xx errors are on by default.
- The public `/showcase` feed exposes only review text, rating, name, and reply — never escalation
  reasons, validation issues, or internal statuses.

---

## Development

```bash
npm run dev        # watch mode (tsx)
npm test           # 221 tests: unit, HTTP, and end-to-end against mock providers
npm run lint       # ESLint (typescript-eslint)
npm run typecheck  # source and tests
npm run check      # all of the above
npm run build
```

Tests need no API key and make no external network calls — the adapters run against local mocks
of the Anthropic and OpenAI wire protocols. CI (`.github/workflows/ci.yml`) runs typecheck, lint,
tests, build, `npm audit` on production dependencies, and a Docker build on every push and PR.

### Project layout

```
src/index.ts              boot: env + config → DB → background worker → HTTP server
src/server.ts             security headers, CORS, routes, error handler
src/ingestion/            POST /reviews: auth, rate limits, validation, idempotency
src/pipeline.ts           classify → generate → decide status → store + owe notifications
src/classification/       rating tier + escalation detection
src/generation/           provider adapters, prompt building, policy data, output validator
src/routing/outbox.ts     durable email/callback delivery with retries
src/intake/worker.ts      async intake queue processing
src/worker.ts             the background retry loop
src/admin/                auth, dashboard, approve/edit/reject/showcase/retry API
src/db/                   SQLite schema, additive migrations, queries
src/widget/               embeddable browser widgets (plain JS)
prompts/                  editable instruction templates
```

---

## v1 scope

**In:** review intake by authenticated API, personalized auto-replies with enforced guardrails,
signed callback delivery with retries, email routing, website showcase, admin dashboard with
edit-before-post and an audit trail, optional public review form, Docker packaging.

**Out:** platform connectors, multi-tenant SaaS hosting, multiple instances against one database,
managed inference, multi-language replies (the personalization check is English-only and simply
skips non-English reviews).
