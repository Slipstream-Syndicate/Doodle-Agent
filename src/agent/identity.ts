import type { ClientConfig } from "../config/schema";

/**
 * The public identity attached to a posted reply, mirroring how Play Store and App Store
 * show a developer response: avatar, responder name, and a badge marking it automated.
 *
 * Everything here is derived from config with sensible fallbacks, so a deployment that
 * sets nothing still gets a coherent identity rather than an anonymous block of text.
 */
export interface AgentIdentity {
  displayName: string;
  avatarUrl: string | null;
  avatarInitials: string;
  avatarColor: string;
  showBotBadge: boolean;
  botBadgeText: string;
  botBadgeLabel: string;
}

/** First letters of the first two words, e.g. "Doodle Support" -> "DS", "Doodle" -> "D". */
export function deriveInitials(name: string): string {
  const words = name
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/[\s-]+/)
    .filter(Boolean);

  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 1).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function resolveAgentIdentity(client: ClientConfig): AgentIdentity {
  // Default mirrors the platform convention of naming the responder after the product.
  const displayName = client.agent.displayName ?? `${client.productName} — Response Agent`;

  return {
    displayName,
    avatarUrl: client.agent.avatarUrl ?? null,
    // Initials come from the product, not the agent name, so "Doodle - Response Agent"
    // renders as "D" rather than "DR".
    avatarInitials: client.agent.avatarInitials ?? deriveInitials(client.productName),
    avatarColor: client.agent.avatarColor,
    showBotBadge: client.agent.showBotBadge,
    botBadgeText: client.agent.botBadgeText,
    botBadgeLabel: "This reply was written automatically",
  };
}

/**
 * The sign-off a reply must end with, or null when there is none.
 *
 * Default is NO sign-off. The avatar and agent name rendered directly above the reply
 * already identify the responder -- exactly how a Play Store developer reply works -- so
 * a trailing "-- The X Team" inside the body is redundant. A deployment that still wants
 * one sets `agent.signature` explicitly.
 */
export function resolveSignature(client: ClientConfig): string | null {
  const configured = client.agent.signature;
  if (configured === undefined) return null;
  const trimmed = configured.trim();
  return trimmed.length > 0 ? trimmed : null;
}
