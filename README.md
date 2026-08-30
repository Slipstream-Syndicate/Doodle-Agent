# AI Review Response Agent

A self-hosted agent that replies to your customer reviews.

**You already collect the reviews.** Send them to this agent and it writes a **personalized**
public reply, hands it back to your system, and routes the review onward — low ratings to your
internal feedback inbox, high ratings to a showcase feed for your website.

It does not collect reviews. That stays yours.

Think of the reply bots on the Play Store or App Store, except you run it yourself, on your own
infrastructure, with your own LLM key.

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
| Sign-off | Every reply ends with your configured team sign-off |
| Substance | One-word brush-offs; ≤3★ replies too thin to name the problem |
| Contact channel | ≤3★ replies that give the reviewer nowhere to follow up |

A failing draft is sent back to the model **with the specific reasons**, and regenerated (up to
`llm.maxAttempts`). If it still fails, the reply is **never posted** — it is held as `needs_review`
and the team is emailed. A held reply is not returned to the reviewer's browser either.

---

## Quick start (Docker)

```bash
cp client.config.example.json client.config.json   # edit for your company
cp .env.example .env                               # add your keys
docker compose up -d
```

Then open `http://localhost:3000/admin?token=YOUR_ADMIN_TOKEN`.

## Quick start (local)

```bash
npm install
cp client.config.example.json client.config.json
cp .env.example .env
npm run build && npm start      # or: npm run dev
```

Requires **Node 23.4+** (it uses Node's built-in `node:sqlite`, so there is no native module to
compile — no build tools needed on any platform).

---

## Configuration

Two files, split by sensitivity.

### `client.config.json` — behaviour (safe to commit if you want)

```json
{
  "productName": "Acme Widgets",
  "tone": "professional and warm, plain language, no corporate jargon",
  "publicContactChannel": "support@acmewidgets.example.com",
  "feedbackPortal": { "email": "product-feedback-internal@acmewidgets.example.com" },
  "competitors": ["WidgetCo", "GadgetWorks"],
  "llm": { "provider": "anthropic", "model": "claude-sonnet-5", "maxAttempts": 3 },
  "automation": { "requireApproval": { "high": false, "low": false } },
  "showcase": { "requireApproval": false, "autoPublishMinRating": 4 },
  "allowedOrigins": ["https://acmewidgets.example.com"]
}
```

| Field | Meaning |
| --- | --- |
| `publicContactChannel` | Shown **publicly** in replies. Kept separate from `feedbackPortal.email` on purpose — the validator blocks the internal inbox from ever appearing in a reply. |
| `feedbackPortal.email` | **Internal** inbox that receives low-rated reviews, escalations, and held replies. |
| `competitors` | Names the reply may never mention. |
| `llm.provider` | `anthropic` or `openai`. |
| `llm.baseUrl` | Optional. Point at any OpenAI-compatible gateway (LiteLLM, Azure, a local model). |
| `automation.requireApproval` | Per-tier human approval gate. **Off by default** — auto-post is the intended behaviour. |
| `showcase.requireApproval` | Require approval before a review appears on your website. |
| `allowedOrigins` | Sites allowed to call the API from a browser. Empty = same-origin only. Never `*` by default. |

### `.env` — secrets (never commit)

```bash
LLM_API_KEY=          # key for your provider (not needed if llm.baseUrl is self-hosted)
CALLBACK_SECRET=      # optional; signs outbound callbacks with HMAC-SHA256
ADMIN_TOKEN=          # protects /admin — min 24 chars: openssl rand -hex 32
SMTP_HOST=            # where low-rated reviews get emailed
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
INGEST_RATE_LIMIT=20  # accepted submissions per IP per 15 min
```

---

## How a review flows through

```
[Widget / POST /reviews]
        │
        ▼
[Classify: rating tier + escalation scan]
        │
        ▼
[Generate reply ⇄ validate  ← regenerates with feedback on failure]
        │
        ├── passed ────────► posted   (or held, if the approval gate is on)
        └── failed ────────► needs_review — NOT posted, team emailed
                │
                ▼
     ┌──────────┴───────────┐
     ▼                      ▼
 ≤3★ → feedback inbox   4-5★ → showcase feed → your website
     │
     └── escalation-flagged → priority email, at ANY rating
```

**Escalation triggers** (legal threat, named employee, churn/competitor threat, billing dispute)
always page a human — even on a 5-star review — while the normal reply still goes out.

---

## Sending reviews in

Your system POSTs each review; the agent replies.

```bash
curl -X POST https://reviews.yourcompany.com/reviews \
  -H 'content-type: application/json' \
  -d '{
        "externalId": "shopify-review-9931",
        "reviewerName": "Jamie",
        "rating": 2,
        "text": "The fuse burnt out after two days."
      }'
```

`externalId` is your own review id. It comes back on every response and callback so you can
attach the reply to the right record, and it makes intake **idempotent** — retry the same id and
you get the original reply back (`"duplicate": true`), not a second charge and a second reply.

### Getting the reply back

**Synchronous** (default) — the reply is in the response, but you wait through generation:

```json
{ "id": 41, "externalId": "shopify-review-9931", "status": "posted",
  "reply": "We're sorry the fuse burnt out…", "agent": { "displayName": "Doodle - Response Agent", … } }
```

**Asynchronous** (`integration.mode: "async"`) — returns **202** at once and POSTs the finished
reply to `integration.callbackUrl`.

Use it when a slow response would hurt: a customer waiting on a form, a platform webhook with a
short timeout, or a bulk import. Sync generation was measured at **5.1s** for one review (2.5s
provider latency plus one guardrail retry) — already past Shopify`s 5s webhook timeout, and up to
~7.6s at `maxAttempts: 3`.

Accepted reviews are written to a durable queue **before** the 202 is returned, and anything
unfinished is resumed at startup — so a crash or deploy mid-generation does not silently swallow a
review you were told had been accepted.

```json
{ "event": "reply.posted",
  "review": { "id": 41, "externalId": "shopify-review-9931", "rating": 2, … },
  "reply":  { "status": "posted", "text": "We're sorry the fuse burnt out…", "agent": { … } },
  "escalation": { "flagged": false, "reasons": [] } }
```

Set `CALLBACK_SECRET` and each delivery carries `x-review-agent-signature: sha256=…`, an HMAC over
the exact body. Verify it before trusting the payload:

```js
const expected = "sha256=" + crypto.createHmac("sha256", SECRET).update(rawBody).digest("hex");
if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) reject();
```

A reply that failed the guardrails is **never** shipped out: you get `event: "reply.held"` with
`reply.text: null`, and it waits in the dashboard for a human.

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

**Editing a template cannot weaken the product.** Templates are guidance; enforcement is separate
and runs against the model`s output in `src/generation/validation.ts`. Delete the no-refunds line
from the template and a refund promise is still blocked — there is a test asserting every
enforceable constraint keeps a matching validator.

---

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/reviews` | public, rate-limited | Hand the agent a review; returns the reply (sync) or 202 (async) |
| `GET` | `/agent` | public | The agent's display identity for rendering a reply |
| `GET` | `/showcase` | public | Published 4-5★ reviews for your website |
| `GET` | `/widget/*.js` | public | Embeddable widgets |
| `GET` | `/health` | public | Liveness probe |
| `GET` | `/admin` | token | Dashboard: approve/reject held replies |
| `GET` | `/admin/stats` | token | Counts and average rating |
| `GET` | `/admin/reviews?status=pending\|escalated` | token | List reviews |
| `POST` | `/admin/reviews/:id/approve` \| `/reject` | token | Publish or bury a held reply |
| `POST` | `/admin/reviews/:id/reply` | token | Edit a held reply and post it (re-validated) |

Admin auth: `Authorization: Bearer $ADMIN_TOKEN`, or visit `/admin?token=...` once in a browser —
the token is swapped for an `HttpOnly; SameSite=Strict` cookie and stripped from the URL.

---

## Embedding the widgets

```html
<!-- Collect reviews -->
<div id="review-widget"></div>
<script src="https://reviews.yourcompany.com/widget/review-form.js"
        data-target="#review-widget"></script>

<!-- Show them off -->
<div id="review-showcase"></div>
<script src="https://reviews.yourcompany.com/widget/showcase.js"
        data-target="#review-showcase" data-limit="6"></script>
```

Add your site to `allowedOrigins` or the browser will block the calls. A live demo of both widgets
is served at `/widget/demo.html`.

---

## Security notes

- **Prompt injection.** Review text is untrusted. Angle brackets and invisible/bidi characters are
  neutralized so a review cannot forge the `<review>` delimiter, and the output validator runs
  regardless — so even a fully subverted model cannot publish a refund promise. There's an
  end-to-end test that asserts exactly this.
- **XSS.** The admin dashboard escapes all review text; the showcase widget builds DOM nodes with
  `textContent` rather than `innerHTML`.
- **Rate limiting.** `POST /reviews` is capped per IP — each accepted review costs an LLM call.
- **Admin token** is compared in constant time (hashed, `timingSafeEqual`).
- **CORS** is an explicit allowlist; empty means same-origin only.
- Helmet security headers, a 64 kB body cap, and opaque 5xx errors are on by default.
- The public `/showcase` feed exposes only review text, rating, name, and reply — never escalation
  reasons, validation issues, or internal statuses.

---

## Development

```bash
npm run dev        # watch mode
npm test           # 163 tests (unit + HTTP + end-to-end against a mock provider)
npm run typecheck
npm run build
```

Tests need no API key and make no network calls — the end-to-end suite runs the real OpenAI adapter
against a local mock of the provider's wire protocol.

---

## v1 scope

**In:** review intake by API, personalized auto-replies with enforced guardrails, signed callback
delivery back to your system, email routing, website showcase, admin dashboard with edit-before-post,
Docker packaging.

**Out:** collecting reviews (that's yours), platform connectors, multi-tenant SaaS hosting, managed
inference, multi-language replies.
