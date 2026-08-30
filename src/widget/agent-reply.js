/**
 * Shared renderer for an agent reply block.
 *
 * Mirrors the Play Store / App Store developer-response convention: an avatar, the
 * responder's name, and a badge that makes it unmistakable the reply is automated.
 * Both widgets use this so the reply looks identical wherever it appears.
 *
 * Everything is built with createElement/textContent -- never innerHTML -- because the
 * reply and reviewer text ultimately originate from public input.
 */
(function (global) {
  "use strict";

  var STYLE_ID = "agent-reply-styles";

  var STYLES =
    ".agr{margin-top:.75rem;padding:.75rem .85rem;background:var(--agr-bg,#f1f3f4);" +
    "border-radius:8px;font:inherit}" +
    ".agr-head{display:flex;align-items:center;gap:.55rem;margin-bottom:.45rem}" +
    ".agr-avatar{width:32px;height:32px;border-radius:50%;flex:0 0 32px;display:flex;" +
    "align-items:center;justify-content:center;color:#fff;font-weight:600;font-size:.85rem;" +
    "overflow:hidden;object-fit:cover;user-select:none}" +
    ".agr-avatar img{width:100%;height:100%;object-fit:cover;display:block}" +
    ".agr-id{display:flex;align-items:center;gap:.35rem;flex-wrap:wrap;min-width:0}" +
    ".agr-name{font-weight:600;font-size:.9rem;color:var(--agr-fg,#202124)}" +
    ".agr-badge{display:inline-flex;align-items:center;gap:.22rem;padding:.08rem .4rem;" +
    "border-radius:999px;background:var(--agr-badge-bg,#e3e7ea);color:var(--agr-badge-fg,#5f6368);" +
    "font-size:.68rem;font-weight:600;letter-spacing:.02em;text-transform:uppercase;white-space:nowrap}" +
    ".agr-badge svg{width:11px;height:11px;display:block}" +
    ".agr-date{font-size:.75rem;color:var(--agr-muted,#5f6368)}" +
    ".agr-body{font-size:.9rem;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;" +
    "color:var(--agr-fg,#202124)}";

  function injectStyles(doc) {
    if (doc.getElementById(STYLE_ID)) return;
    var style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLES;
    doc.head.appendChild(style);
  }

  /** Small robot glyph, inline so it needs no external asset and inherits currentColor. */
  function botIcon(doc) {
    var NS = "http://www.w3.org/2000/svg";
    var svg = doc.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");

    var path = doc.createElementNS(NS, "path");
    // Antenna, head outline, eyes.
    path.setAttribute(
      "d",
      "M12 2a1 1 0 0 1 1 1v1.6h3.2A3.8 3.8 0 0 1 20 8.4v7.2a3.8 3.8 0 0 1-3.8 3.8H7.8A3.8 3.8 0 0 1 4 15.6V8.4a3.8 3.8 0 0 1 3.8-3.8H11V3a1 1 0 0 1 1-1zM8.9 10.3a1.45 1.45 0 1 0 0 2.9 1.45 1.45 0 0 0 0-2.9zm6.2 0a1.45 1.45 0 1 0 0 2.9 1.45 1.45 0 0 0 0-2.9zM2.4 10.2a1 1 0 0 1 1 1v3a1 1 0 1 1-2 0v-3a1 1 0 0 1 1-1zm19.2 0a1 1 0 0 1 1 1v3a1 1 0 1 1-2 0v-3a1 1 0 0 1 1-1z"
    );
    svg.appendChild(path);
    return svg;
  }

  function buildAvatar(doc, agent) {
    var avatar = doc.createElement("div");
    avatar.className = "agr-avatar";
    avatar.style.background = agent.avatarColor || "#1a73e8";

    if (agent.avatarUrl) {
      var img = doc.createElement("img");
      img.src = agent.avatarUrl;
      img.alt = "";
      // If the image 404s, fall back to initials rather than an empty circle.
      img.addEventListener("error", function () {
        avatar.textContent = agent.avatarInitials || "?";
      });
      avatar.appendChild(img);
    } else {
      avatar.textContent = agent.avatarInitials || "?";
    }

    avatar.setAttribute("aria-hidden", "true");
    return avatar;
  }

  function formatDate(value) {
    if (!value) return "";
    var date = new Date(String(value).replace(" ", "T") + (String(value).includes("Z") ? "" : "Z"));
    if (isNaN(date.getTime())) return "";
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  /**
   * @param {Document} doc
   * @param {{displayName:string, avatarUrl:?string, avatarInitials:string, avatarColor:string,
   *          showBotBadge:boolean, botBadgeText:string, botBadgeLabel:string}} agent
   * @param {string} replyText
   * @param {string} [dateValue]
   * @returns {HTMLElement}
   */
  function renderAgentReply(doc, agent, replyText, dateValue) {
    injectStyles(doc);

    var wrap = doc.createElement("div");
    wrap.className = "agr";

    var head = doc.createElement("div");
    head.className = "agr-head";
    head.appendChild(buildAvatar(doc, agent));

    var idBlock = doc.createElement("div");
    idBlock.className = "agr-id";

    var name = doc.createElement("span");
    name.className = "agr-name";
    name.textContent = agent.displayName || "Response Agent";
    idBlock.appendChild(name);

    if (agent.showBotBadge) {
      var badge = doc.createElement("span");
      badge.className = "agr-badge";
      badge.title = agent.botBadgeLabel || "Automated reply";
      badge.appendChild(botIcon(doc));
      badge.appendChild(doc.createTextNode(agent.botBadgeText || "Automated"));
      idBlock.appendChild(badge);
    }

    var dateText = formatDate(dateValue);
    if (dateText) {
      var date = doc.createElement("span");
      date.className = "agr-date";
      date.textContent = "· " + dateText;
      idBlock.appendChild(date);
    }

    head.appendChild(idBlock);
    wrap.appendChild(head);

    var body = doc.createElement("div");
    body.className = "agr-body";
    body.textContent = replyText;
    wrap.appendChild(body);

    return wrap;
  }

  global.AgentReply = { render: renderAgentReply };
})(typeof window !== "undefined" ? window : globalThis);
