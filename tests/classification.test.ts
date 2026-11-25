import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyReview } from "../src/classification";

describe("classifyReview — tiering", () => {
  it("treats 4 and 5 stars as the high tier", () => {
    assert.equal(classifyReview({ rating: 5, text: "Love it" }).tier, "high");
    assert.equal(classifyReview({ rating: 4, text: "Pretty good" }).tier, "high");
  });

  it("treats 3 stars and below as the low tier, per the spec boundary", () => {
    for (const rating of [1, 2, 3] as const) {
      assert.equal(classifyReview({ rating, text: "Not great" }).tier, "low");
    }
  });
});

describe("classifyReview — escalation triggers", () => {
  const cases: Array<{ text: string; reason: string }> = [
    { text: "I am contacting my lawyer about this.", reason: "Legal or security threat" },
    { text: "This is a data breach of my personal information.", reason: "Legal or security threat" },
    { text: "I am cancelling my subscription today.", reason: "Churn or competitor threat" },
    { text: "You overcharged me twice this month.", reason: "Billing dispute" },
  ];

  for (const { text, reason } of cases) {
    it(`flags: ${reason}`, () => {
      const result = classifyReview({ rating: 1, text });
      assert.equal(result.escalation.flagged, true);
      assert.ok(
        result.escalation.reasons.includes(reason),
        `expected ${reason}, got ${result.escalation.reasons.join(", ")}`
      );
    });
  }

  it("flags a high-rated review too — escalation is rating-independent", () => {
    const result = classifyReview({
      rating: 5,
      text: "Great product, but you overcharged me and I am contacting a lawyer.",
    });
    assert.equal(result.tier, "high");
    assert.equal(result.escalation.flagged, true);
  });

  it("collects every distinct trigger present", () => {
    const result = classifyReview({
      rating: 1,
      text: "I am switching to a competitor and my lawyer will be in touch about the billing error.",
    });
    assert.ok(result.escalation.reasons.length >= 2);
  });

  it("leaves an ordinary complaint unflagged", () => {
    const result = classifyReview({ rating: 2, text: "The fuse burnt out after two days." });
    assert.equal(result.escalation.flagged, false);
    assert.deepEqual(result.escalation.reasons, []);
  });
});

describe("classifyReview — escalation phrasing coverage", () => {
  /**
   * Regression net for the detector's realistic-phrasing gaps. Reviewers do not write
   * "an employee named John"; they write "John at the front desk was rude". Missing those
   * meant a spec-mandated escalation silently received only an automated reply.
   */
  const mustFlag: Array<[string, string, string]> = [
    ["legal, paraphrased", "I will be speaking with my legal team about this.", "Legal or security threat"],
    ["legal, court threat", "I am taking you to court over this.", "Legal or security threat"],
    ["legal, regulator", "I am reporting you to trading standards.", "Legal or security threat"],
    ["employee, natural phrasing", "John at the front desk was extremely rude.", "Named-employee complaint"],
    ["employee, role then name", "Your technician Dave never showed up.", "Named-employee complaint"],
    ["employee, name then role", "Priya, the manager, refused to help.", "Named-employee complaint"],
    ["employee, conduct verb", "Sarah hung up on me twice.", "Named-employee complaint"],
    ["churn, paraphrased", "Taking my business elsewhere.", "Churn or competitor threat"],
    ["churn, account deletion", "Closing my account today.", "Churn or competitor threat"],
    ["billing, double billed", "I was double billed and nobody will fix it.", "Billing dispute"],
    ["billing, unauthorized", "There was an unauthorized charge on my card.", "Billing dispute"],
  ];

  for (const [name, text, reason] of mustFlag) {
    it(`flags ${name}`, () => {
      const result = classifyReview({ rating: 2, text });
      assert.equal(result.escalation.flagged, true, `missed: ${text}`);
      assert.ok(
        result.escalation.reasons.includes(reason),
        `expected "${reason}", got ${result.escalation.reasons.join(", ") || "(none)"}`
      );
    });
  }

  const mustNotFlag: Array<[string, string]> = [
    ["ordinary praise", "The fast-charge dock is brilliant and the battery lasts all weekend."],
    ["ordinary complaint", "The fuse burnt out after two days of light use."],
    ["mild gripe", "Setup took longer than I expected but it works fine now."],
  ];

  for (const [name, text] of mustNotFlag) {
    it(`leaves ${name} unflagged`, () => {
      assert.equal(classifyReview({ rating: 3, text }).escalation.flagged, false);
    });
  }
});

describe("classifyReview — ordinary reviews do not page anyone", () => {
  /**
   * Every flag sends a [PRIORITY] email. These used to fire on everyday English --
   * a capitalized first word read as an employee's name, "going to" read as churn --
   * which buries the real escalations in noise.
   */
  const ordinary: Array<[string, string]> = [
    ["a sentence opening with a verb", "Arrived on time and works well."],
    ["a delivery note", "Delivered in two days, love it."],
    ["a generic product gripe", "The app is useless on Android."],
    ["a pronoun subject", "It was useless after the update."],
    ["future tense", "I'm going to recommend it to friends."],
    ["an easy cancellation", "Easy to cancel an order if needed."],
    ["an adjective before staff", "Friendly staff and quick shipping."],
    ["a setup remark", "Installation was quick and the manual is clear."],
  ];

  for (const [name, text] of ordinary) {
    it(`leaves ${name} unflagged`, () => {
      const result = classifyReview({ rating: 4, text });
      assert.equal(result.escalation.flagged, false, `wrongly flagged (${result.escalation.reasons.join(", ")}): ${text}`);
    });
  }

  it("still catches a cancellation threat phrased plainly", () => {
    assert.ok(classifyReview({ rating: 1, text: "I'm cancelling my account." }).escalation.flagged);
    assert.ok(classifyReview({ rating: 1, text: "We will cancel and move to a competitor." }).escalation.flagged);
  });
});
