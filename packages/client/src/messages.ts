import { type Room, RpcError } from 'livekit-client';

import { abortable } from './abortable.js';
import { findAgent } from './agent.js';
import { WayloVoiceError } from './errors.js';

export const MESSAGE_METHOD = 'waylo.message';
export const RESUME_METHOD = 'waylo.resume';

// Mirrors `SendSessionMessageDto.text` in application packages/api/openapi.json.
export const MESSAGE_MAX_LENGTH = 4000;

export const RETRY_MS = 1000;
// Longer than the 45 s a call may spend reconnecting.
export const GIVE_UP_AFTER_MS = 60_000;

// The agent's own answers: malformed, not from this call's visitor, and the call is ending.
export const REFUSED_CODES = { ended: 4010, malformed: 4000, notCaller: 4003 } as const;

// Sending again can't change these. Anything else may be the network, and the message id makes it
// safe to send again: the agent answers one id once.
const FINAL_CODES: ReadonlySet<unknown> = new Set([
  ...Object.values(REFUSED_CODES),
  RpcError.ErrorCode.REQUEST_PAYLOAD_TOO_LARGE,
  RpcError.ErrorCode.UNSUPPORTED_SERVER,
]);

/** Calls the agent, again and again while the connection is down, until it answers. */
export class AgentCalls {
  readonly #room: Room;
  readonly #signal: AbortSignal;
  #messages: Promise<unknown> = Promise.resolve();

  constructor(room: Room, signal: AbortSignal) {
    this.#room = room;
    this.#signal = signal;
  }

  /** Resolves once the agent has the message. One at a time, so a retry never lands after a later one. */
  sendMessage(id: string, text: string): Promise<void> {
    const sent = this.#messages.then(() =>
      this.#call(MESSAGE_METHOD, JSON.stringify({ id, text })),
    );

    this.#messages = sent.catch(() => undefined);

    return sent;
  }

  /** Asks the agent to send every line of the chat again. */
  resume(): Promise<void> {
    return this.#call(RESUME_METHOD, '');
  }

  async #call(method: string, payload: string): Promise<void> {
    const giveUpAt = Date.now() + GIVE_UP_AFTER_MS;

    for (;;) {
      this.#signal.throwIfAborted();

      try {
        // LiveKit waits up to 15 s for an answer: the last try must not outlast the deadline.
        await within(
          abortable(this.#perform(method, payload), this.#signal),
          giveUpAt - Date.now(),
        );

        return;
      } catch (error) {
        this.#signal.throwIfAborted();
        const isFinal =
          error instanceof WayloVoiceError || FINAL_CODES.has((error as { code?: unknown }).code);

        if (isFinal || Date.now() + RETRY_MS >= giveUpAt) throw error;
        await abortable(new Promise(resolve => setTimeout(resolve, RETRY_MS)), this.#signal);
        // The wait runs long when the laptop sleeps. A try now could deliver what is reported failed.
        if (Date.now() >= giveUpAt) throw error;
      }
    }
  }

  async #perform(method: string, payload: string): Promise<void> {
    const { localParticipant } = this.#room;

    // The server drops data from a browser that may not send it, and says nothing.
    if (localParticipant.permissions?.canPublishData === false) {
      throw new WayloVoiceError('MESSAGE_FAILED', new Error('This session takes no messages.'));
    }

    // Read on every try: the agent may be new to the room after a reconnect.
    const agent = findAgent(this.#room);

    if (!agent) throw new Error('No agent in the room.');
    await localParticipant.performRpc({ destinationIdentity: agent.identity, method, payload });
  }
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The agent did not answer in time.')), ms);
  });

  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// crypto.randomUUID() exists only on HTTPS and localhost.
export function createMessageId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));

  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

export function requireMessage(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';

  // Characters, as the agent counts them: an emoji is one, though its length is two.
  if (text === '' || [...text].length > MESSAGE_MAX_LENGTH) {
    throw new RangeError(`text must be a string of 1 to ${MESSAGE_MAX_LENGTH} characters.`);
  }

  return text;
}
