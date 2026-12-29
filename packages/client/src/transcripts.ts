import { DataStreamErrorReason, type Room, type TextStreamReader } from 'livekit-client';

import { WayloVoiceError } from './errors.js';
import type { WayloVoiceTranscript } from './state.js';

export const TRANSCRIPTION_TOPIC = 'lk.transcription';
const SEGMENT_ID_ATTRIBUTE = 'lk.segment_id';
const FINAL_ATTRIBUTE = 'lk.transcription_final';
// Set by the agent on every line of a text chat, and on none of a voice call.
const ORDER_ATTRIBUTE = 'waylo.seq';

export interface TranscriptHandlers {
  getSessionId(): string | undefined;
  onError(error: WayloVoiceError): void;
  onTranscript(line: WayloVoiceTranscript): void;
}

/** The visitor's typed messages, shown before the agent sends them back as lines. */
export interface TypedLines {
  add(messageId: string, text: string): void;
  /** False when the agent already sent the message back: it did arrive. */
  fail(messageId: string, text: string): boolean;
}

// LiveKit ends open streams with AbnormalEnd when the sender leaves, including during a full
// reconnect. Checked by name and reason so a second livekit-client copy still matches.
function isCutOff(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'DataStreamError' &&
    (error as { reason?: unknown }).reason === DataStreamErrorReason.AbnormalEnd
  );
}

function readOrder(attributes: Record<string, string> | undefined): number | undefined {
  const value = attributes?.[ORDER_ATTRIBUTE];

  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** Reads LiveKit's native transcription streams. Register before connect so no line is missed. */
export function listenToTranscripts(
  room: Room,
  signal: AbortSignal,
  handlers: TranscriptHandlers,
): TypedLines {
  const finals = new Set<string>();
  const chatLengths = new Map<string, number>();

  room.registerTextStreamHandler(TRANSCRIPTION_TOPIC, (reader, { identity }) => {
    readLine(reader, identity).catch(() => undefined);
  });

  function toLineId(identity: string, segment: string): string {
    return `${handlers.getSessionId() ?? ''}:${identity}:${segment}`;
  }

  function toTypedLine(messageId: string, text: string): WayloVoiceTranscript {
    const id = toLineId(room.localParticipant.identity, messageId);

    return { final: false, id, speaker: 'user', text };
  }

  // The agent sends a chat's lines again after a reconnect; a line never gets shorter meanwhile.
  function isLonger(id: string, text: string): boolean {
    if (text.length <= (chatLengths.get(id) ?? 0)) return false;
    chatLengths.set(id, text.length);

    return true;
  }

  async function readLine(reader: TextStreamReader, identity: string): Promise<void> {
    // LiveKit always sets lk.segment_id; the stream id keeps text visible if it ever does not.
    const segment = reader.info.attributes?.[SEGMENT_ID_ATTRIBUTE] ?? reader.info.id;
    const order = readOrder(reader.info.attributes);
    const isChat = order !== undefined;
    const id = toLineId(identity, segment);
    const line = {
      id,
      ...(isChat && { order }),
      speaker: identity === room.localParticipant.identity ? 'user' : 'agent',
    } as const;
    let text = '';
    let cutOff = false;

    try {
      for await (const chunk of reader.withAbortSignal(signal)) {
        if (finals.has(id)) return;
        text += chunk;
        if (!isChat || isLonger(id, text)) handlers.onTranscript({ ...line, final: false, text });
      }
    } catch (error) {
      if (signal.aborted) return;

      if (!isCutOff(error)) {
        handlers.onError(new WayloVoiceError('TRANSCRIPT_FAILED', error));

        return;
      }

      // The rest of a chat line comes after the reconnect.
      if (isChat) return;
      cutOff = true;
    }

    // A cut-off line keeps what arrived. Otherwise the final marker may arrive only in the stream
    // trailer, merged in when the stream ends.
    const final = cutOff ? text !== '' : reader.info.attributes?.[FINAL_ATTRIBUTE] === 'true';

    if (signal.aborted || finals.has(id) || !final) return;
    finals.add(id);
    handlers.onTranscript({ ...line, final: true, text });
  }

  return {
    add: (messageId, text) => {
      const line = toTypedLine(messageId, text);

      chatLengths.set(line.id, text.length);
      handlers.onTranscript(line);
    },
    fail: (messageId, text) => {
      const line = toTypedLine(messageId, text);

      if (finals.has(line.id)) return false;
      handlers.onTranscript({ ...line, failed: true });

      return true;
    },
  };
}
