/**
 * Embeddable review submission widget.
 *
 * Usage:
 *   <div id="review-widget"></div>
 *   <script src="https://your-deployment/widget/review-form.js" data-target="#review-widget"></script>
 *
 * Posts to /reviews on the origin the script was loaded from. That origin must list the
 * host page in `allowedOrigins` in client.config.json, or the browser will block the call.
 */
(function () {
  "use strict";

  var script = document.currentScript;
  var targetSelector = script.getAttribute("data-target") || "#review-widget";
  var apiBase = new URL(script.src).origin;
  var showReply = script.getAttribute("data-show-reply") !== "false";

  // Preload the shared reply renderer so a posted reply can render with the agent header.
  (function preloadRenderer() {
    if (window.AgentReply) return;
    var tag = document.createElement("script");
    tag.src = apiBase + "/widget/agent-reply.js";
    document.head.appendChild(tag);
  })();

  var STYLES =
    ".arf{font:15px/1.5 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;max-width:34rem}" +
    ".arf fieldset{border:1px solid #d5d5d5;border-radius:8px;padding:1rem}" +
    ".arf legend{padding:0 .4rem;font-weight:600}" +
    ".arf label{display:block;margin:.6rem 0 .2rem;font-size:.88rem}" +
    ".arf input,.arf select,.arf textarea{width:100%;padding:.45rem .55rem;border:1px solid #ccc;" +
    "border-radius:6px;font:inherit;background:#fff;color:#111}" +
    ".arf textarea{min-height:6rem;resize:vertical}" +
    ".arf button{margin-top:.8rem;padding:.5rem 1rem;border:0;border-radius:6px;background:#2563eb;" +
    "color:#fff;font:inherit;cursor:pointer}" +
    ".arf button[disabled]{opacity:.6;cursor:progress}" +
    ".arf-status{margin:.7rem 0 0;font-size:.88rem}" +
    ".arf-status[data-tone=error]{color:#b91c1c}" +
    ".arf-status[data-tone=ok]{color:#15803d}" +
    ".arf-reply{margin-top:.7rem;padding:.6rem .8rem;background:#f4f4f5;border-radius:6px;" +
    "font-size:.9rem;white-space:pre-wrap}";

  function injectStyles() {
    if (document.getElementById("arf-styles")) return;
    var style = document.createElement("style");
    style.id = "arf-styles";
    style.textContent = STYLES;
    document.head.appendChild(style);
  }

  function mount() {
    var target = document.querySelector(targetSelector);
    if (!target) return;
    injectStyles();

    var form = document.createElement("form");
    form.className = "arf";
    form.noValidate = false;
    form.innerHTML =
      "<fieldset>" +
      "<legend>Leave a review</legend>" +
      '<label for="arf-rating">Rating</label>' +
      '<select id="arf-rating" name="rating" required>' +
      '<option value="5">5 - Excellent</option>' +
      '<option value="4">4 - Good</option>' +
      '<option value="3">3 - Okay</option>' +
      '<option value="2">2 - Poor</option>' +
      '<option value="1">1 - Terrible</option>' +
      "</select>" +
      '<label for="arf-name">Name (optional)</label>' +
      '<input id="arf-name" name="reviewerName" type="text" maxlength="80" autocomplete="name" />' +
      '<label for="arf-text">Your review</label>' +
      '<textarea id="arf-text" name="text" required maxlength="5000"></textarea>' +
      '<button type="submit">Submit review</button>' +
      '<p class="arf-status" role="status" aria-live="polite"></p>' +
      "</fieldset>";

    target.textContent = "";
    target.appendChild(form);

    var status = form.querySelector(".arf-status");
    var button = form.querySelector("button");

    function setStatus(message, tone) {
      status.textContent = message;
      if (tone) {
        status.setAttribute("data-tone", tone);
      } else {
        status.removeAttribute("data-tone");
      }
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var data = new FormData(form);
      var payload = { rating: Number(data.get("rating")), text: String(data.get("text") || "").trim() };
      var name = String(data.get("reviewerName") || "").trim();
      if (name) payload.reviewerName = name;

      if (!payload.text) {
        setStatus("Please write a short review before submitting.", "error");
        return;
      }

      button.disabled = true;
      setStatus("Submitting...");

      fetch(apiBase + "/reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
        .then(function (res) {
          if (res.status === 429) throw new Error("rate-limited");
          if (!res.ok) throw new Error("request-failed");
          return res.json();
        })
        .then(function (result) {
          form.reset();
          setStatus("Thanks for your feedback!", "ok");

          // A reply is only returned when it passed the compliance checks and was posted.
          // Held drafts return null, and nothing is shown until a human clears them.
          if (showReply && result && result.reply) {
            var node;
            if (window.AgentReply && result.agent) {
              node = window.AgentReply.render(document, result.agent, result.reply, new Date().toISOString());
            } else {
              node = document.createElement("div");
              node.className = "arf-reply";
              node.textContent = result.reply;
            }
            status.insertAdjacentElement("afterend", node);
          }
        })
        .catch(function (error) {
          setStatus(
            error && error.message === "rate-limited"
              ? "You have submitted several reviews recently. Please try again later."
              : "Something went wrong. Please try again.",
            "error"
          );
        })
        .finally(function () {
          button.disabled = false;
        });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
