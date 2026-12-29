import type { WayloVoiceErrorCode } from './errors.js';
import type { SessionEndReason } from './session-outcome.js';

/** What a visitor reads when a text chat can't start, or has to stop. */
export interface VisitorMessages {
  readonly ended: string;
  readonly unavailable: string;
}

/**
 * Used when Waylo can't be reached or the endpoint sent no message. Mirrors the defaults in
 * application packages/api/src/common/chat-messages.ts.
 */
export const DEFAULT_VISITOR_MESSAGES: VisitorMessages = {
  ended: 'Our chat has to end here. Please contact us directly and our team will help you.',
  unavailable:
    "Chat isn't available right now. Please contact us directly and our team will help you.",
};

const MAX_LENGTH = 500;

// The visitor or the agent ended these on purpose, or the visitor's own connection did.
const ORDINARY_END_REASONS: ReadonlySet<SessionEndReason> = new Set([
  'agent_end',
  'caller_goodbye',
  'caller_hangup',
  'caller_inactive',
  'caller_objected',
  'client_end',
  'connection_lost',
]);

/** A reason this SDK doesn't know is not ordinary: the visitor gets a next step, not silence. */
export function isOrdinaryEnd(reason: SessionEndReason | undefined): boolean {
  return reason !== undefined && ORDINARY_END_REASONS.has(reason);
}

/** Codes the visitor can act on: sign in, or reconnect. The host words those itself. */
export function isVisitorsOwn(code: WayloVoiceErrorCode): boolean {
  return code === 'ACCESS_DENIED' || code === 'AUTH_REQUIRED' || code === 'CONNECTION_LOST';
}

export function readVisitorMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  // By character, as the Waylo API counts: cutting an emoji in half would show a broken one.
  return [...value.trim()].slice(0, MAX_LENGTH).join('') || undefined;
}

/** The session's own messages, with the default for any it left out. */
export function readVisitorMessages(value: unknown): VisitorMessages {
  const { ended, unavailable } = (
    typeof value === 'object' && value !== null ? value : {}
  ) as Partial<Record<keyof VisitorMessages, unknown>>;

  return {
    ended: readVisitorMessage(ended) ?? DEFAULT_VISITOR_MESSAGES.ended,
    unavailable: readVisitorMessage(unavailable) ?? DEFAULT_VISITOR_MESSAGES.unavailable,
  };
}
