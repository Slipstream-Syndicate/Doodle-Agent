import type { AgentIdentity } from "../agent/identity";
import type { OutboxItem, QueuedIntake, ReviewStats } from "../db";
import type { ReviewRecord } from "../types";

/**
 * Escape text for HTML. Review text and reviewer names are attacker-controlled, so
 * rendering them unescaped in the operator's dashboard would be stored XSS against the
 * one browser session that holds the admin token.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Fixed operator messages, selected by code so nothing from the URL is ever rendered. */
export const NOTICES = {
  not_found: "That item no longer exists.",
  not_actionable: "That reply has already been posted or rejected, so it cannot be changed this way.",
  override_required:
    "This draft still fails the compliance checks. Edit it, or tick \"post even if checks fail\" to approve it anyway.",
  edit_held: "Edited reply failed the compliance checks and was not posted.",
  reply_required: "replyText is required.",
  reply_too_long: "replyText is too long.",
  not_publishable: "Only a posted reply on an eligible rating can be published to the showcase.",
  bad_action: "Unknown action.",
  no_callback: "No callback URL is configured.",
} as const;
export type NoticeCode = keyof typeof NOTICES;

const STYLES = `
  :root { color-scheme: light dark; --bg:#ffffff; --fg:#1a1a1a; --muted:#666; --border:#e0e0e0;
          --card:#fafafa; --accent:#2563eb; --warn:#b45309; --danger:#b91c1c; --ok:#15803d; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#16181d; --fg:#f0f0f0; --muted:#9aa0aa; --border:#2c3038; --card:#1e2127;
            --accent:#60a5fa; --warn:#fbbf24; --danger:#f87171; --ok:#4ade80; }
  }
  * { box-sizing: border-box; }
  body { margin:0; padding:2rem 1rem; background:var(--bg); color:var(--fg);
         font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width: 62rem; margin: 0 auto; }
  header { display:flex; justify-content:space-between; align-items:flex-start; gap:1rem; }
  h1 { font-size:1.4rem; margin:0 0 .25rem; }
  .sub { color:var(--muted); margin:0 0 1.5rem; font-size:.9rem; }
  .notice { border:1px solid var(--warn); color:var(--warn); border-radius:8px; padding:.6rem .9rem; margin-bottom:1.25rem; }
  .stats { display:flex; flex-wrap:wrap; gap:.75rem; margin-bottom:1.75rem; }
  .stat { background:var(--card); border:1px solid var(--border); border-radius:8px;
          padding:.6rem .9rem; min-width:7rem; }
  .stat b { display:block; font-size:1.3rem; }
  .stat span { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.04em; }
  .stat.alert b { color:var(--danger); }
  h2 { font-size:1.05rem; margin:1.75rem 0 .75rem; padding-bottom:.4rem; border-bottom:1px solid var(--border); }
  .card { background:var(--card); border:1px solid var(--border); border-left-width:4px;
          border-radius:8px; padding:1rem; margin-bottom:.9rem; }
  .card.needs_review { border-left-color:var(--danger); }
  .card.pending_approval { border-left-color:var(--warn); }
  .card.posted { border-left-color:var(--ok); }
  .meta { display:flex; flex-wrap:wrap; gap:.5rem; align-items:center; margin-bottom:.6rem;
          font-size:.82rem; color:var(--muted); }
  .tag { border:1px solid var(--border); border-radius:999px; padding:.1rem .55rem; font-size:.74rem; }
  .tag.danger { color:var(--danger); border-color:currentColor; }
  .tag.warn { color:var(--warn); border-color:currentColor; }
  .tag.ok { color:var(--ok); border-color:currentColor; }
  blockquote { margin:.5rem 0; padding:.55rem .8rem; border-left:2px solid var(--border);
               white-space:pre-wrap; overflow-wrap:anywhere; }
  .reply { background:rgba(127,127,127,.09); border-radius:6px; padding:.55rem .8rem;
           white-space:pre-wrap; overflow-wrap:anywhere; }
  .agent-head { display:flex; align-items:center; gap:.5rem; margin-bottom:.45rem; }
  .agent-avatar { width:26px; height:26px; border-radius:50%; flex:0 0 26px; display:flex;
                  align-items:center; justify-content:center; color:#fff; font-weight:600;
                  font-size:.72rem; overflow:hidden; }
  .agent-avatar img { width:100%; height:100%; object-fit:cover; }
  .agent-name { font-weight:600; font-size:.84rem; }
  .agent-bot { display:inline-flex; align-items:center; gap:.2rem; padding:.05rem .4rem;
               border-radius:999px; background:rgba(127,127,127,.18); color:var(--muted);
               font-size:.65rem; font-weight:700; text-transform:uppercase; letter-spacing:.03em; }
  .issues { margin:.6rem 0 0; padding-left:1.1rem; color:var(--danger); font-size:.85rem; }
  form { display:inline; }
  button { font:inherit; cursor:pointer; border-radius:6px; border:1px solid var(--border);
           padding:.35rem .8rem; background:var(--bg); color:var(--fg); }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.danger { color:var(--danger); border-color:currentColor; }
  .editor { margin-top:.75rem; }
  .editor summary { cursor:pointer; font-size:.84rem; color:var(--accent); list-style:none; }
  .editor summary::-webkit-details-marker { display:none; }
  .editor summary::before { content:'✎  '; }
  .editor textarea { width:100%; min-height:7rem; margin-top:.6rem; padding:.6rem .7rem;
                     border:1px solid var(--border); border-radius:6px; background:var(--bg);
                     color:var(--fg); font:inherit; font-size:.88rem; line-height:1.5; resize:vertical; }
  .editor-row { display:flex; align-items:center; gap:.75rem; margin-top:.6rem; flex-wrap:wrap; }
  .editor-note { font-size:.78rem; color:var(--muted); }
  .override { display:inline-flex; align-items:center; gap:.35rem; font-size:.78rem; color:var(--muted); }
  .actions { margin-top:.75rem; display:flex; gap:.5rem; flex-wrap:wrap; align-items:center; }
  .empty { color:var(--muted); font-style:italic; }
  table { width:100%; border-collapse:collapse; font-size:.85rem; }
  th, td { text-align:left; padding:.4rem .5rem; border-bottom:1px solid var(--border); vertical-align:top; }
  td.err { color:var(--danger); overflow-wrap:anywhere; }
`;

/** The agent's identity strip, matching what the public widgets render. */
function renderAgentHeader(agent: AgentIdentity): string {
  const avatarInner = agent.avatarUrl
    ? `<img src="${escapeHtml(agent.avatarUrl)}" alt="" />`
    : escapeHtml(agent.avatarInitials);

  const badge = agent.showBotBadge
    ? `<span class="agent-bot" title="${escapeHtml(agent.botBadgeLabel)}">${escapeHtml(agent.botBadgeText)}</span>`
    : "";

  return `<div class="agent-head"><div class="agent-avatar" style="background:${escapeHtml(agent.avatarColor)}">${avatarInner}</div><span class="agent-name">${escapeHtml(agent.displayName)}</span>${badge}</div>`;
}

function statusTag(record: ReviewRecord): string {
  const cls =
    record.replyStatus === "needs_review" || record.replyStatus === "rejected"
      ? "danger"
      : record.replyStatus === "pending_approval"
        ? "warn"
        : "ok";
  return `<span class="tag ${cls}">${escapeHtml(record.replyStatus)}</span>`;
}

function callbackTag(record: ReviewRecord): string {
  if (record.callbackStatus === "not_configured") return "";
  const cls = record.callbackStatus === "failed" ? "danger" : record.callbackStatus === "pending" ? "warn" : "ok";
  return `<span class="tag ${cls}">callback: ${escapeHtml(record.callbackStatus)}</span>`;
}

function postButton(action: string, label: string, opts: { cls?: string; fields?: Record<string, string> } = {}): string {
  const fields = Object.entries(opts.fields ?? {})
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`)
    .join("");
  return `<form method="post" action="${escapeHtml(action)}">${fields}<button${opts.cls ? ` class="${opts.cls}"` : ""} type="submit">${escapeHtml(label)}</button></form>`;
}

function renderCard(record: ReviewRecord, agent: AgentIdentity): string {
  const base = `/admin/reviews/${record.id}`;
  const issues = record.validationIssues.length
    ? `<ul class="issues">${record.validationIssues
        .map((issue) => `<li><code>${escapeHtml(issue.code)}</code> — ${escapeHtml(issue.detail)}</li>`)
        .join("")}</ul>`
    : "";

  const escalation = record.escalationFlagged
    ? `<span class="tag danger">escalated: ${escapeHtml(record.escalationReasons.join(", "))}</span>`
    : "";
  const source = record.source === "public" ? `<span class="tag warn">public form</span>` : "";

  const actionable = record.replyStatus === "pending_approval" || record.replyStatus === "needs_review";
  const failing = record.replyStatus === "needs_review";

  const editor = actionable
    ? `<details class="editor"${record.validationIssues.length ? " open" : ""}>
         <summary>Edit this reply before posting</summary>
         <form method="post" action="${base}/reply">
           <textarea name="replyText" required maxlength="5000">${escapeHtml(record.replyText)}</textarea>
           <div class="editor-row">
             <button class="primary" type="submit">Save &amp; post</button>
             <label class="override">
               <input type="checkbox" name="override" value="true" /> post even if checks fail
             </label>
           </div>
           <p class="editor-note">Your edit is re-checked against the same rules before it goes live.</p>
         </form>
       </details>`
    : "";

  const buttons: string[] = [];
  if (actionable) {
    buttons.push(
      failing
        ? postButton(`${base}/approve`, "Approve anyway (override checks)", { cls: "danger", fields: { override: "true" } })
        : postButton(`${base}/approve`, "Approve & post", { cls: "primary" })
    );
    buttons.push(postButton(`${base}/reject`, "Reject"));
  }
  if (record.replyStatus === "posted" && record.showcaseStatus === "pending_approval") {
    buttons.push(postButton(`${base}/showcase`, "Publish to website", { cls: "primary", fields: { action: "publish" } }));
    buttons.push(postButton(`${base}/showcase`, "Keep off website", { fields: { action: "exclude" } }));
  }
  if (record.callbackStatus === "failed") {
    buttons.push(postButton(`${base}/callback`, "Resend callback"));
  }
  const actions = buttons.length ? `<div class="actions">${buttons.join("")}</div>` : "";

  return `<article class="card ${escapeHtml(record.replyStatus)}">
    <div class="meta">
      <strong>#${record.id}</strong>
      <span>${"★".repeat(record.rating)}${"☆".repeat(5 - record.rating)}</span>
      <span>${escapeHtml(record.reviewerName ?? "anonymous")}</span>
      <span>${escapeHtml(record.createdAt)}</span>
      ${statusTag(record)}
      <span class="tag">showcase: ${escapeHtml(record.showcaseStatus)}</span>
      ${callbackTag(record)}
      ${source}
      ${escalation}
    </div>
    <blockquote>${escapeHtml(record.text)}</blockquote>
    <div class="reply">${renderAgentHeader(agent)}${escapeHtml(record.replyText || "(no draft produced)")}</div>
    ${issues}
    ${editor}
    ${actions}
  </article>`;
}

function renderBacklog(parked: QueuedIntake[], failed: OutboxItem[]): string {
  if (parked.length === 0 && failed.length === 0) return "";
  const rows = [
    ...parked.map(
      (item) =>
        `<tr><td>queued review #${item.id}${item.externalId ? ` (${escapeHtml(item.externalId)})` : ""}</td>` +
        `<td>${item.attempts} attempts</td><td class="err">${escapeHtml(item.lastError ?? "")}</td>` +
        `<td>${postButton(`/admin/queue/${item.id}/retry`, "Retry")}</td></tr>`
    ),
    ...failed.map(
      (item) =>
        `<tr><td>${escapeHtml(item.kind)} for review #${item.reviewId}</td>` +
        `<td>${item.attempts} attempts</td><td class="err">${escapeHtml(item.lastError ?? "")}</td>` +
        `<td>${postButton(`/admin/deliveries/${item.id}/retry`, "Retry")}</td></tr>`
    ),
  ].join("");
  return `<h2>Stuck work (${parked.length + failed.length})</h2>
  <table><thead><tr><th>Item</th><th>Tries</th><th>Last error</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
}

export interface DashboardData {
  pending: ReviewRecord[];
  recent: ReviewRecord[];
  stats: ReviewStats;
  parkedIntake: QueuedIntake[];
  failedDeliveries: OutboxItem[];
  productName: string;
  agent: AgentIdentity;
  notice: NoticeCode | null;
}

export function renderDashboard(data: DashboardData): string {
  const { stats, agent } = data;
  const stat = (label: string, value: string | number, alert = false) =>
    `<div class="stat${alert ? " alert" : ""}"><b>${escapeHtml(String(value))}</b><span>${escapeHtml(label)}</span></div>`;

  const section = (records: ReviewRecord[], emptyMessage: string) =>
    records.length
      ? records.map((record) => renderCard(record, agent)).join("")
      : `<p class="empty">${escapeHtml(emptyMessage)}</p>`;

  const stuck = stats.parked + stats.failedDeliveries;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>Review Agent — ${escapeHtml(data.productName)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Review Agent</h1>
      <p class="sub">${escapeHtml(data.productName)}</p>
    </div>
    ${postButton("/admin/logout", "Sign out")}
  </header>
  ${data.notice ? `<p class="notice" role="status">${escapeHtml(NOTICES[data.notice])}</p>` : ""}

  <div class="stats">
    ${stat("total", stats.total)}
    ${stat("posted", stats.posted)}
    ${stat("awaiting approval", stats.pendingApproval)}
    ${stat("needs review", stats.needsReview, stats.needsReview > 0)}
    ${stat("escalated", stats.escalated)}
    ${stat("on website", stats.published)}
    ${stat("avg rating", stats.averageRating === null ? "—" : stats.averageRating.toFixed(2))}
    ${stat("in queue", stats.queued)}
    ${stat("stuck", stuck, stuck > 0)}
  </div>

  <h2>Needs your attention (${data.pending.length})</h2>
  ${section(data.pending, "Nothing waiting. Every reply was generated and posted automatically.")}

  ${renderBacklog(data.parkedIntake, data.failedDeliveries)}

  <h2>Recent activity</h2>
  ${section(data.recent, "No reviews yet.")}
</main>
</body>
</html>`;
}
