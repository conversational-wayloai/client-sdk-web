import { DisconnectReason } from 'livekit-client';

export type CallPhase =
  'active' | 'ended' | 'failed' | 'idle' | 'starting' | 'stopped' | 'stopping';

export type DisconnectDecision = 'abort_start' | 'end' | 'fail' | 'ignore' | 'lose';

export interface DisconnectInput {
  isConnected: boolean;
  isReconnecting: boolean;
  isTextChat: boolean;
  outcome: SessionOutcome | null;
  phase: CallPhase;
  reason: DisconnectReason | undefined;
}

// Mirrors SESSION_END_REASONS in application packages/api/src/common/session-lifecycle.ts.
export const SESSION_END_REASONS = [
  'caller_hangup',
  'caller_inactive',
  'caller_goodbye',
  'caller_not_joined',
  'connection_lost',
  'agent_end',
  'disclosure_failed',
  'caller_objected',
  'busy',
  'no_answer',
  'rejected',
  'cancelled',
  'provider_error',
  'provider_key_failed',
  'brain_error',
  'worker_error',
  'max_duration',
  'timeout',
  'client_end',
] as const;

export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

export interface SessionOutcome {
  endReason?: SessionEndReason;
  state: 'error' | 'finished';
}

// Without a worker verdict, only these reasons mean the call broke.
export const ERROR_DISCONNECT_REASONS: ReadonlySet<DisconnectReason> = new Set([
  DisconnectReason.AGENT_ERROR,
  DisconnectReason.DUPLICATE_IDENTITY,
  DisconnectReason.JOIN_FAILURE,
  DisconnectReason.MEDIA_FAILURE,
  DisconnectReason.SERVER_SHUTDOWN,
]);

// These mean the visitor's own link died, not the room or the agent.
export const LOST_DISCONNECT_REASONS: ReadonlySet<DisconnectReason> = new Set([
  DisconnectReason.CONNECTION_TIMEOUT,
  DisconnectReason.SIGNAL_CLOSE,
  DisconnectReason.STATE_MISMATCH,
]);

export function decideAgentLeft(outcome: SessionOutcome | null): 'end' | 'fail' {
  return outcome?.state === 'finished' ? 'end' : 'fail';
}

export function decideDisconnect({
  isConnected,
  isReconnecting,
  isTextChat,
  outcome,
  phase,
  reason,
}: DisconnectInput): DisconnectDecision {
  // Before connect resolves, the pending connect() rejects with the real cause (a 401 must stay
  // SESSION_EXPIRED), so the event adds nothing.
  if (phase === 'starting') return isConnected ? 'abort_start' : 'ignore';
  if (phase !== 'active') return 'ignore';
  if (outcome) return outcome.state === 'error' ? 'fail' : 'end';

  // LiveKit gives up reconnecting with no reason at all. With one, the server closed the room
  // meanwhile, which a chat tells apart from the visitor's own connection.
  if (isReconnecting && (reason === undefined || !isTextChat)) return 'lose';
  if (reason !== undefined && LOST_DISCONNECT_REASONS.has(reason)) return 'lose';

  // The agent says how every chat ended, so a room that just closes means it couldn't.
  if (isTextChat) return 'fail';

  return reason !== undefined && ERROR_DISCONNECT_REASONS.has(reason) ? 'fail' : 'end';
}

// Unknown values from a newer worker are dropped, not thrown.
export function readSessionOutcome(
  attributes: Readonly<Record<string, string>> | undefined,
): SessionOutcome | null {
  const status = attributes?.session_status;

  if (status !== 'completed' && status !== 'failed') return null;

  const endReason = SESSION_END_REASONS.find(reason => reason === attributes?.session_end_reason);
  const state = status === 'failed' ? 'error' : 'finished';

  return endReason ? { endReason, state } : { state };
}
