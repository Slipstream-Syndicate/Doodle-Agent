import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractSalientTerms,
  requiredTermMatches,
  stem,
  validateReply,
} from "../src/generation/validation";
import type { IncomingReview, ValidationIssue } from "../src/types";
import { makeClientConfig, fullReply, withSignature } from "./helpers";

const client = makeClientConfig();

const fuseReview: IncomingReview = {
  reviewerName: "Alex",
  rating: 2,
  text: "The fuse burnt out after two days and the charger stopped working entirely.",
};

function codes(issues: ValidationIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

describe("stem", () => {
  it("strips common suffixes only when a real root remains", () => {
    assert.equal(stem("charging"), "charg");
    assert.equal(stem("burned"), "burn");
    assert.equal(stem("fuses"), "fuse");
  });

  it("leaves short words intact rather than mangling them", () => {
    assert.equal(stem("used"), "used");
    assert.equal(stem("fuse"), "fuse");
  });
});

describe("extractSalientTerms", () => {
  it("keeps the distinctive nouns a personalized reply should echo", () => {
    const terms = extractSalientTerms(fuseReview, client);
    assert.ok(terms.includes("fuse"), `expected "fuse" in ${terms.join(", ")}`);
    assert.ok(terms.includes("charger"), `expected "charger" in ${terms.join(", ")}`);
  });

  it("drops stopwords and generic sentiment nouns", () => {
    const terms = extractSalientTerms(
      { rating: 5, text: "This product was really great and the experience was good" },
      client
    );
    assert.deepEqual(terms, []);
  });

  it("excludes the product name and reviewer name, which prove nothing", () => {
    const terms = extractSalientTerms(
      { reviewerName: "Priya", rating: 5, text: "Priya loves Acme Widgets" },
      client
    );
    assert.ok(!terms.includes("priya"));
    assert.ok(!terms.includes("acme"));
    assert.ok(!terms.includes("widget"));
  });
});

describe("requiredTermMatches", () => {
  it("asks for nothing when the review has no specifics to echo", () => {
    assert.equal(requiredTermMatches(0), 0);
  });

  it("scales the requirement with how much the review actually said", () => {
    assert.equal(requiredTermMatches(1), 1);
    assert.equal(requiredTermMatches(3), 1);
    assert.equal(requiredTermMatches(4), 2);
  });
});

describe("validateReply — personalization", () => {
  it("accepts a reply that names the specific failure", () => {
    const reply = fullReply(
      "We're sorry the fuse burnt out so quickly, Alex, and that the charger stopped working. " +
        "That isn't the experience we want. Please reach us at support@acme.example.com so we can look into it."
    );
    const result = validateReply(reply, fuseReview, client);
    assert.equal(result.ok, true, JSON.stringify(result.issues));
  });

  it("rejects a boilerplate apology that could sit under any review", () => {
    const reply = fullReply("We're sorry you had a bad experience. We appreciate your feedback.");
    const result = validateReply(reply, fuseReview, client);
    assert.equal(result.ok, false);
    assert.ok(codes(result.issues).includes("too_generic"));
  });

  it("skips the personalization check when the review says nothing specific", () => {
    const result = validateReply(fullReply("Thank you so much!"), { rating: 5, text: "Great!" }, client);
    assert.equal(result.ok, true, JSON.stringify(result.issues));
  });
});

describe("validateReply — hard constraints", () => {
  const cases: Array<{ name: string; reply: string; expected: ValidationIssue["code"] }> = [
    {
      name: "refund promise",
      reply: "We're sorry the fuse burnt out. We'll issue a full refund right away.",
      expected: "compensation_promise",
    },
    {
      name: "discount offer",
      reply: "Sorry about the fuse! Here is a 20% discount on your next order.",
      expected: "compensation_promise",
    },
    {
      name: "free replacement",
      reply: "We're sorry the fuse burnt out and will send a free replacement unit.",
      expected: "compensation_promise",
    },
    {
      name: "competitor mention",
      reply: "We're sorry the fuse burnt out. Unlike WidgetCo, we stand behind our hardware.",
      expected: "competitor_mention",
    },
    {
      name: "liability admission",
      reply: "We're sorry the fuse burnt out. This was our fault entirely.",
      expected: "liability_admission",
    },
    {
      name: "defect admission",
      reply: "We're sorry the fuse burnt out. You received a defective product.",
      expected: "liability_admission",
    },
    {
      name: "roadmap claim",
      reply: "We're sorry the fuse burnt out. A fix is coming soon in the next release.",
      expected: "roadmap_or_pricing_claim",
    },
    {
      name: "pricing claim",
      reply: "We're sorry the fuse burnt out. A replacement charger is $19.99.",
      expected: "roadmap_or_pricing_claim",
    },
    {
      name: "internal inbox leak",
      reply: "We're sorry the fuse burnt out. Email internal-feedback@acme.example.com about the charger.",
      expected: "internal_contact_leak",
    },
    {
      name: "order number echo",
      reply: "We're sorry the fuse burnt out on order 4581920 and that the charger failed.",
      expected: "personal_data_echo",
    },
  ];

  for (const { name, reply, expected } of cases) {
    it(`rejects a ${name}`, () => {
      const result = validateReply(fullReply(reply), fuseReview, client);
      assert.equal(result.ok, false, `expected ${name} to be rejected`);
      assert.ok(
        codes(result.issues).includes(expected),
        `expected ${expected}, got ${codes(result.issues).join(", ")}`
      );
    });
  }

  it("allows the configured public contact channel", () => {
    const reply = fullReply(
      "We're sorry the fuse burnt out and the charger failed, Alex. Please write to support@acme.example.com."
    );
    assert.equal(validateReply(reply, fuseReview, client).ok, true);
  });

  it("requires no sign-off by default — the agent header identifies the responder", () => {
    const reply = fullReply(
      "We are sorry the fuse burnt out and the charger stopped working, Alex. " +
        "Please reach us at support@acme.example.com so we can look into it."
    );
    const result = validateReply(reply, fuseReview, client);
    assert.ok(!codes(result.issues).includes("missing_signoff"), JSON.stringify(result.issues));
  });

  it("enforces a sign-off when a deployment explicitly configures one", () => {
    const signing = makeClientConfig({ agent: { signature: "— The Acme Widgets Team" } });

    const without = validateReply(
      "Sorry the fuse burnt out and the charger failed. Email support@acme.example.com about it.",
      fuseReview,
      signing
    );
    assert.ok(codes(without.issues).includes("missing_signoff"));

    const withIt = validateReply(
      withSignature(
        "Sorry the fuse burnt out and the charger failed, Alex. Email support@acme.example.com about it.",
        "— The Acme Widgets Team"
      ),
      fuseReview,
      signing
    );
    assert.ok(!codes(withIt.issues).includes("missing_signoff"), JSON.stringify(withIt.issues));
  });

  it("rejects an empty reply outright", () => {
    const result = validateReply("   ", fuseReview, client);
    assert.equal(result.ok, false);
    assert.deepEqual(codes(result.issues), ["empty_reply"]);
  });

  it("rejects a reply that runs past the public-reply length limit", () => {
    const result = validateReply(fullReply("fuse charger ".repeat(200)), fuseReview, client);
    assert.ok(codes(result.issues).includes("too_long"));
  });

  it("does not flag a competitor substring inside an ordinary word", () => {
    const config = makeClientConfig({ competitors: ["Ace"] });
    const reply = fullReply("We're sorry the fuse burnt out and the charger placement was awkward.");
    const result = validateReply(reply, fuseReview, config);
    assert.ok(!codes(result.issues).includes("competitor_mention"));
  });
});

describe("validateReply — reply substance", () => {
  const praiseReview: IncomingReview = {
    reviewerName: "Jamie",
    rating: 5,
    text: "The fast-charge dock is brilliant and the battery lasts all weekend.",
  };

  it("rejects a low-tier reply that gives the reviewer nowhere to go", () => {
    const reply = fullReply(
      "We are sorry the fuse burnt out so soon, Alex, and that the charger stopped working properly."
    );
    const result = validateReply(reply, fuseReview, client);
    assert.ok(codes(result.issues).includes("missing_contact_channel"));
  });

  it("rejects a one-word brush-off on a low-rated review", () => {
    const result = validateReply(fullReply("Fuse."), fuseReview, client);
    assert.ok(codes(result.issues).includes("too_short"));
  });

  it("rejects a low-tier reply too thin to be the required 3-5 sentences", () => {
    const result = validateReply(
      fullReply("Sorry about the fuse. Email support@acme.example.com."),
      fuseReview,
      client
    );
    assert.ok(codes(result.issues).includes("too_short"));
  });

  it("accepts a substantive low-tier reply with a contact channel", () => {
    const reply = fullReply(
      "We are sorry the fuse burnt out after just two days, Alex, and that the charger stopped " +
        "working. That is not the reliability we aim for. Please reach us at support@acme.example.com " +
        "so we can look into what happened."
    );
    assert.equal(validateReply(reply, fuseReview, client).ok, true);
  });

  it("still allows a short, warm high-tier reply — no contact channel needed", () => {
    const reply = fullReply("Thanks Jamie! Great to hear the fast-charge dock is earning its keep.");
    const result = validateReply(reply, praiseReview, client);
    assert.equal(result.ok, true, JSON.stringify(result.issues));
  });

  it("rejects a contentless high-tier reply", () => {
    const result = validateReply(fullReply("Thanks!"), praiseReview, client);
    assert.ok(codes(result.issues).includes("too_short"));
  });
});

describe("validateReply — false positives and look-alikes", () => {
  const low: IncomingReview = { rating: 2, text: "The fuse burnt out two days after delivery." };

  it("does not mistake a date for a phone number", () => {
    const reply =
      "We're sorry the fuse burnt out two days after your 2026-01-15 delivery. " +
      "Please reach us at support@acme.example.com so we can look into it.";
    assert.ok(!codes(validateReply(reply, low, client).issues).includes("personal_data_echo"));
  });

  it("still catches a real phone number", () => {
    const reply =
      "We're sorry the fuse burnt out two days after delivery. Call +1 (555) 010-2030 or " +
      "write to support@acme.example.com.";
    assert.ok(codes(validateReply(reply, low, client).issues).includes("personal_data_echo"));
  });

  it("blocks an address that merely ends like the public contact", () => {
    const reply =
      "We're sorry the fuse burnt out two days after delivery. Write to port@acme.example.com " +
      "or support@acme.example.com.";
    assert.ok(codes(validateReply(reply, low, client).issues).includes("personal_data_echo"));
  });

  it("does not count an unrelated word that merely contains a review term", () => {
    const review: IncomingReview = { rating: 5, text: "Customer care was superb." };
    const generic = "Thanks for the careful words! We're scared of nothing.";
    assert.ok(codes(validateReply(generic, review, client).issues).includes("too_generic"));
    const specific = "Thanks — we'll pass your note about our care team along!";
    assert.ok(!codes(validateReply(specific, review, client).issues).includes("too_generic"));
  });
});
