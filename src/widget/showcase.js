/**
 * Embeddable showcase widget -- renders published high-rated reviews and the posted
 * replies for display on the client's own website.
 *
 * Usage:
 *   <div id="review-showcase"></div>
 *   <script src="https://your-deployment/widget/showcase.js"
 *           data-target="#review-showcase" data-limit="6"></script>
 */
(function () {
  "use strict";

  var script = document.currentScript;
  var targetSelector = script.getAttribute("data-target") || "#review-showcase";
  var limit = script.getAttribute("data-limit") || "6";
  var showReplies = script.getAttribute("data-show-replies") !== "false";
  var apiBase = new URL(script.src).origin;
  var agentIdentity = null;

  var STYLES =
    ".ars{font:15px/1.55 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;" +
    "display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr))}" +
    ".ars-card{border:1px solid #e2e2e2;border-radius:10px;padding:1rem;background:#fff;color:#111}" +
    ".ars-rating{color:#f59e0b;letter-spacing:.08em}" +
    ".ars-text{margin:.5rem 0;white-space:pre-wrap;overflow-wrap:anywhere}" +
    ".ars-author{color:#666;font-size:.85rem}" +
    ".ars-reply{margin-top:.6rem;padding:.5rem .7rem;background:#f6f6f7;border-radius:6px;" +
    "font-size:.88rem;white-space:pre-wrap;overflow-wrap:anywhere}" +
    ".ars-reply b{display:block;font-size:.76rem;text-transform:uppercase;letter-spacing:.05em;color:#666}";

  /** Load the shared reply renderer from the origin this script came from. */
  function loadRenderer(done) {
    if (window.AgentReply) return done();
    var tag = document.createElement("script");
    tag.src = apiBase + "/widget/agent-reply.js";
    tag.onload = done;
    tag.onerror = function () { done(); };
    document.head.appendChild(tag);
  }

  function injectStyles() {
    if (document.getElementById("ars-styles")) return;
    var style = document.createElement("style");
    style.id = "ars-styles";
    style.textContent = STYLES;
    document.head.appendChild(style);
  }

  /**
   * Built with createElement/textContent rather than innerHTML: review text is written by
   * members of the public, so interpolating it into markup on the client's own marketing
   * site would be a stored-XSS vector.
   */
  function buildCard(entry) {
    var card = document.createElement("article");
    card.className = "ars-card";

    var rating = document.createElement("div");
    rating.className = "ars-rating";
    var stars = Math.max(0, Math.min(5, Number(entry.rating) || 0));
    rating.textContent = "★".repeat(stars) + "☆".repeat(5 - stars);
    rating.setAttribute("aria-label", stars + " out of 5 stars");
    card.appendChild(rating);

    var text = document.createElement("p");
    text.className = "ars-text";
    text.textContent = entry.text;
    card.appendChild(text);

    var author = document.createElement("div");
    author.className = "ars-author";
    author.textContent = entry.reviewerName || "Verified customer";
    card.appendChild(author);

    if (showReplies && entry.reply && window.AgentReply && agentIdentity) {
      card.appendChild(window.AgentReply.render(document, agentIdentity, entry.reply, entry.createdAt));
    } else if (showReplies && entry.reply) {
      // Renderer or identity unavailable: still show the reply rather than dropping it.
      var reply = document.createElement("div");
      reply.className = "ars-reply";
      reply.textContent = entry.reply;
      card.appendChild(reply);
    }

    return card;
  }

  function mount() {
    var target = document.querySelector(targetSelector);
    if (!target) return;

    Promise.all([
      fetch(apiBase + "/showcase?limit=" + encodeURIComponent(limit)).then(function (res) {
        if (!res.ok) throw new Error("request-failed");
        return res.json();
      }),
      fetch(apiBase + "/agent").then(function (res) { return res.ok ? res.json() : null; }).catch(function () { return null; }),
      new Promise(function (resolve) { loadRenderer(resolve); }),
    ])
      .then(function (results) {
        var entries = results[0];
        agentIdentity = results[1];
        if (!Array.isArray(entries) || entries.length === 0) return;
        injectStyles();
        var list = document.createElement("div");
        list.className = "ars";
        entries.forEach(function (entry) {
          list.appendChild(buildCard(entry));
        });
        target.textContent = "";
        target.appendChild(list);
      })
      .catch(function () {
        // Fail quietly: a broken review widget must not break the client's page.
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
