import { listShowcaseReviews } from "../../db";
import type { ReviewRecord } from "../../types";

/**
 * Public shape of a showcase entry. Deliberately narrower than ReviewRecord: internal
 * fields (escalation reasons, validation issues, statuses) must never reach the public
 * website feed.
 */
export interface ShowcaseEntry {
  id: number;
  reviewerName: string | null;
  rating: number;
  text: string;
  reply: string;
  createdAt: string;
}

function toShowcaseEntry(review: ReviewRecord): ShowcaseEntry {
  return {
    id: review.id,
    reviewerName: review.reviewerName,
    rating: review.rating,
    text: review.text,
    reply: review.replyText,
    createdAt: review.createdAt,
  };
}

export function getShowcaseFeed(limit = 20): ShowcaseEntry[] {
  const capped = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
  return listShowcaseReviews(capped).map(toShowcaseEntry);
}
