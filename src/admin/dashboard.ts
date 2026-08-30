import type { AgentIdentity } from "../agent/identity";
import type { ReviewRecord } from "../types";
import type { ReviewStats } from "../db";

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
  h1 { font-size:1.4rem; margin:0 0 .25rem; }
  .sub { color:var(--muted); margin:0 0 1.5rem; font-size:.9rem; }
  .stats { display:flex; flex-wrap:wrap; gap:.75rem; margin-bottom:1.75rem; }
  .stat { background:var(--card); border:1px solid var(--border); border-radius:8px;
          padding:.6rem .9rem; min-width:7rem; }
  .stat b { display:block; font-size:1.3rem; }
  .stat span { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.04em; }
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
  .editor { margin-top:.75rem; }
  .editor summary { cursor:pointer; font-size:.84rem; color:var(--accent); list-style:none; }
  .editor summary::-webkit-details-marker { display:none; }
  .editor summary::before { content:'\u270E  '; }
  .editor textarea { width:100%; min-height:7rem; margin-top:.6rem; padding:.6rem .7rem;
                     border:1px solid var(--border); border-radius:6px; background:var(--bg);
                     color:var(--fg); font:inherit; font-size:.88rem; line-height:1.5; resize:vertical; }
  .editor-row { display:flex; align-items:center; gap:.75rem; margin-top:.6rem; flex-wrap:wrap; }
  .editor-note { font-size:.78rem; color:var(--muted); }
  .override { display:inline-flex; align-items:center; gap:.35rem; font-size:.78rem; color:var(--muted); }
  .actions { margin-top:.75rem; display:flex; gap:.5rem; flex-wrap:wrap; }
  .empty { color:var(--muted); font-style:italic; }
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
    record.replyStatus === "needs_review"
      ? "danger"
      : record.replyStatus === "pending_approval"
        ? "warn"
        : "ok";
  return `<span class="tag ${cls}">${escapeHtml(record.replyStatus)}</span>`;
}

function renderCard(record: ReviewRecord, agent: AgentIdentity): string {
  const issues = record.validationIssues.length
    ? `<ul class="issues">${record.validationIssues
        .map((issue) => `<li><code>${escapeHtml(issue.code)}</code> — ${escapeHtml(issue.detail)}</li>`)
        .join("")}</ul>`
    : "";

  const escalation = record.escalationFlagged
    ? `<span class="tag danger">escalated: ${escapeHtml(record.escalationReasons.join(", "))}</span>`
    : "";

  const actionable = record.replyStatus === "pending_approval" || record.replyStatus === "needs_review";
  const editor = actionable
    ? `<details class="editor"${record.validationIssues.length ? " open" : ""}>
         <summary>Edit this reply before posting</summary>
         <form method="post" action="/admin/reviews/${record.id}/reply">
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

  const actions = actionable
    ? `<div class="actions">
         <form method="post" action="/admin/reviews/${record.id}/approve">
           <button class="primary" type="submit">Approve &amp; post</button>
         </form>
         <form method="post" action="/admin/reviews/${record.id}/reject">
           <button type="submit">Reject</button>
         </form>
       </div>`
    : "";

  return `<article class="card ${escapeHtml(record.replyStatus)}">
    <div class="meta">
      <strong>#${record.id}</strong>
      <span>${"★".repeat(record.rating)}${"☆".repeat(5 - record.rating)}</span>
      <span>${escapeHtml(record.reviewerName ?? "anonymous")}</span>
      <span>${escapeHtml(record.createdAt)}</span>
      ${statusTag(record)}
      <span class="tag">showcase: ${escapeHtml(record.showcaseStatus)}</span>
      ${escalation}
    </div>
    <blockquote>${escapeHtml(record.text)}</blockquote>
    <div class="reply">${renderAgentHeader(agent)}${escapeHtml(record.replyText || "(no draft produced)")}</div>
    ${issues}
    ${editor}
    ${actions}
  </article>`;
}

export function renderDashboard(
  pending: ReviewRecord[],
  recent: ReviewRecord[],
  stats: ReviewStats,
  productName: string,
  agent: AgentIdentity
): string {
  const stat = (label: string, value: string | number) =>
    `<div class="stat"><b>${escapeHtml(String(value))}</b><span>${escapeHtml(label)}</span></div>`;

  const section = (records: ReviewRecord[], emptyMessage: string) =>
    records.length
      ? records.map((record) => renderCard(record, agent)).join("")
      : `<p class="empty">${escapeHtml(emptyMessage)}</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>Review Agent — ${escapeHtml(productName)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
  <h1>Review Agent</h1>
  <p class="sub">${escapeHtml(productName)}</p>

  <div class="stats">
    ${stat("total", stats.total)}
    ${stat("posted", stats.posted)}
    ${stat("awaiting approval", stats.pendingApproval)}
    ${stat("needs review", stats.needsReview)}
    ${stat("escalated", stats.escalated)}
    ${stat("on website", stats.published)}
    ${stat("avg rating", stats.averageRating === null ? "—" : stats.averageRating.toFixed(2))}
  </div>

  <h2>Needs your attention (${pending.length})</h2>
  ${section(pending, "Nothing waiting. Every reply was generated and posted automatically.")}

  <h2>Recent activity</h2>
  ${section(recent, "No reviews yet.")}
</main>
</body>
</html>`;
}
