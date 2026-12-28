import { DataStreamError, DataStreamErrorReason, RpcError } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WayloVoice, WayloVoiceTranscript } from '../../src/index.js';
import { GIVE_UP_AFTER_MS, REFUSED_CODES, RETRY_MS } from '../../src/messages.js';
import { activeCall, activeChat, record } from '../__setup__/active-call.js';
import { wayloVoiceErrorFrom } from '../__setup__/errors.js';
import { audioElements, behavior, deferred, flush, lastRoom } from '../__setup__/fake-room.js';
import { createCall, fetchMock, serveSession, START } from '../__setup__/fake-session-endpoint.js';
import { createTextStream } from '../__setup__/fake-text-stream.js';
import { webSessionBootstrap } from '../__setup__/fixtures.js';

const USER = 'user-session-1';
const AGENT = 'agent';
const TEXT = { ...START, modality: 'text' as const };

type Chat = Awaited<ReturnType<typeof activeChat>>;

const calls: WayloVoice[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

// A chat left running would hear the next test's window events.
afterEach(async () => {
  await Promise.all(calls.splice(0).map(call => call.stop()));
  vi.useRealTimers();
});

async function liveChat(): Promise<Chat> {
  const chat = await activeChat();

  calls.push(chat.call);

  return chat;
}

function openLine({ room }: Pick<Chat, 'room'>, segment: string, order: number, from = AGENT) {
  const stream = createTextStream(`ST_${Math.random()}`, {
    'lk.segment_id': segment,
    'lk.transcription_final': 'false',
    'waylo.seq': String(order),
  });

  room.streamText(stream, from);

  return stream;
}

function rpcCalls({ room }: Pick<Chat, 'room'>, method: string) {
  return room.localParticipant.performRpc.mock.calls
    .map(([call]) => call)
    .filter(call => call.method === method);
}

function senderLeft() {
  return new DataStreamError('Participant left', DataStreamErrorReason.AbnormalEnd);
}

function sendLine(
  chat: Pick<Chat, 'room'>,
  segment: string,
  order: number,
  text: string,
  from = AGENT,
) {
  const stream = openLine(chat, segment, order, from);

  stream.push(text);
  stream.end({ 'lk.transcription_final': 'true' });
}

function sentTexts(chat: Pick<Chat, 'room'>): string[] {
  return rpcCalls(chat, 'waylo.message').map(({ payload }) => JSON.parse(payload).text);
}

/** What a chat UI shows: one row per id, by `order`, with messages on their way last. */
function shown(lines: readonly WayloVoiceTranscript[]): string[] {
  const rows = new Map(lines.map(line => [line.id, line]));

  return [...rows.values()]
    .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity))
    .map(({ final, speaker, text }) => `${speaker}: ${text}${final ? '' : ' …'}`);
}

describe("start({ modality: 'text' })", () => {
  it('asks the session endpoint for a text session and starts no audio', async () => {
    const chat = await liveChat();
    const { call, room } = chat;

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual(TEXT);
    expect(room.localParticipant.createTracks).not.toHaveBeenCalled();
    expect(room.startAudio).not.toHaveBeenCalled();
    expect(room.connect).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      autoSubscribe: false,
    });
    expect(audioElements()).toBe(0);
    expect(call.getState()).toMatchObject({
      agent: 'listening',
      connection: 'connected',
      microphone: 'off',
      playback: 'stopped',
      stage: 'listening',
    });
    expect(call.getState().timings).not.toHaveProperty('microphoneOpenMs');
  });

  it('leaves a voice call as it was: no modality sent, and nothing asked of the agent', async () => {
    const chat = await activeCall();

    calls.push(chat.call);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual(START);
    expect(chat.room.connect).toHaveBeenCalledWith(expect.any(String), expect.any(String), {});
    expect(chat.room.localParticipant.performRpc).not.toHaveBeenCalled();
    expect(chat.call.getState()).toMatchObject({ microphone: 'on', stage: 'preparing' });
  });

  it.each([{}, { modality: 'voice' }])(
    'fails with INVALID_SESSION when the backend created a voice session: %j',
    async session => {
      serveSession(webSessionBootstrap(session));

      await expect(wayloVoiceErrorFrom(createCall().start(TEXT))).resolves.toMatchObject({
        code: 'INVALID_SESSION',
      });
    },
  );

  it('rejects an unknown modality with RangeError', async () => {
    const start = createCall().start({ ...START, modality: 'video' as 'text' });

    await expect(start).rejects.toThrow(RangeError);
  });

  it('says how the chat ended', async () => {
    const { call, room, states } = await liveChat();

    room.setAttributes('agent', {
      session_end_reason: 'caller_goodbye',
      session_status: 'completed',
    });
    room.removeParticipant('agent');
    await flush();

    expect(call.getState().end).toEqual({ reason: 'caller_goodbye', status: 'completed' });
    expect(states.at(-1)?.stage).toBe('ended');
  });

  it('shows that the agent is thinking', async () => {
    const { call, room } = await liveChat();

    room.setAttributes('agent', { 'lk.agent.state': 'thinking' });

    expect(call.getState()).toMatchObject({ agent: 'thinking', stage: 'thinking' });
  });
});

describe('sendMessage()', () => {
  it('shows the message at once and turns it final when the agent sends it back', async () => {
    const chat = await liveChat();
    const sent = chat.call.sendMessage('  Hi there ');

    await flush();
    const [{ destinationIdentity, payload } = { destinationIdentity: '', payload: '{}' }] =
      rpcCalls(chat, 'waylo.message');
    const { id } = JSON.parse(payload);

    expect(destinationIdentity).toBe('agent');
    expect(JSON.parse(payload)).toEqual({ id: expect.any(String), text: 'Hi there' });
    await sent;

    sendLine(chat, id, 3, 'Hi there', USER);
    await flush();

    const line = { id: `session-1:${USER}:${id}`, speaker: 'user', text: 'Hi there' };

    expect(chat.lines).toEqual([
      { ...line, final: false },
      { ...line, final: true, order: 3 },
    ]);
  });

  it('sends one at a time, in order', async () => {
    const chat = await liveChat();
    const first = deferred<string>();

    behavior.rpc = () => first.promise;
    const one = chat.call.sendMessage('one');
    const two = chat.call.sendMessage('two');

    await flush();
    expect(sentTexts(chat)).toEqual(['one']);
    expect(shown(chat.lines)).toEqual(['user: one …', 'user: two …']);

    behavior.rpc = () => Promise.resolve('');
    first.resolve('');
    await Promise.all([one, two]);
    expect(sentTexts(chat)).toEqual(['one', 'two']);
  });

  it('waits for a chat that is still starting', async () => {
    serveSession(webSessionBootstrap({ modality: 'text' }));
    const call = createCall();
    const { lines } = record(call);

    calls.push(call);
    const started = call.start(TEXT);
    const sent = call.sendMessage('early');

    expect(lines).toEqual([]);
    await Promise.all([started, sent]);
    expect(sentTexts({ room: lastRoom() })).toEqual(['early']);
  });

  it.each([
    ['the connection is down', () => RpcError.builtIn('CONNECTION_TIMEOUT')],
    ['the agent has 20 messages waiting', () => new RpcError(4029, 'busy')],
    ['LiveKit fails to send', () => new Error('publisher not connected')],
  ])('sends it again under the same id while %s', async (_name, error) => {
    const chat = await liveChat();

    behavior.rpc = () => Promise.reject(error());
    const sent = chat.call.sendMessage('still there?');

    await vi.advanceTimersByTimeAsync(3 * RETRY_MS);
    behavior.rpc = () => Promise.resolve('');
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await sent;

    const payloads = rpcCalls(chat, 'waylo.message').map(({ payload }) => payload);

    expect(payloads.length).toBeGreaterThan(3);
    expect(new Set(payloads).size).toBe(1);
    expect(shown(chat.lines)).toEqual(['user: still there? …']);
  });

  it('waits for the agent to be back in the room', async () => {
    const chat = await liveChat();

    chat.room.remoteParticipants.clear();
    const sent = chat.call.sendMessage('hello');

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(sentTexts(chat)).toEqual([]);
    chat.room.addAgent();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await sent;
    expect(sentTexts(chat)).toEqual(['hello']);
  });

  it.each(Object.entries(REFUSED_CODES))(
    'fails at once when the agent refuses it: %s',
    async (_name, code) => {
      const chat = await liveChat();

      behavior.rpc = () => Promise.reject(new RpcError(code, 'no'));
      await expect(wayloVoiceErrorFrom(chat.call.sendMessage('hi'))).resolves.toMatchObject({
        cause: { code },
        code: 'MESSAGE_FAILED',
      });
      expect(sentTexts(chat)).toEqual(['hi']);
      expect(chat.lines.at(-1)).toMatchObject({ failed: true, final: false, text: 'hi' });
      expect(chat.errors).toEqual([]);
    },
  );

  it('gives up after a minute and lets the next message through', async () => {
    const chat = await liveChat();

    behavior.rpc = () => Promise.reject(RpcError.builtIn('CONNECTION_TIMEOUT'));
    const failure = wayloVoiceErrorFrom(chat.call.sendMessage('lost'));

    await vi.advanceTimersByTimeAsync(GIVE_UP_AFTER_MS);
    behavior.rpc = () => Promise.resolve('');
    await expect(failure).resolves.toMatchObject({ code: 'MESSAGE_FAILED' });
    await chat.call.sendMessage('next');
    expect(sentTexts(chat).at(-1)).toBe('next');
  });

  it('gives up after a minute though the last try was never answered', async () => {
    const chat = await liveChat();

    behavior.rpc = () => new Promise(() => undefined);
    const failure = wayloVoiceErrorFrom(chat.call.sendMessage('lost'));
    const settled = vi.fn();

    failure.then(settled);
    await vi.advanceTimersByTimeAsync(GIVE_UP_AFTER_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: 'MESSAGE_FAILED' }));
  });

  it('does not send again when the wait outlasts the deadline, as on a laptop that slept', async () => {
    const chat = await liveChat();

    behavior.rpc = () => Promise.reject(RpcError.builtIn('CONNECTION_TIMEOUT'));
    const failure = wayloVoiceErrorFrom(chat.call.sendMessage('lost'));

    await flush();
    behavior.rpc = () => Promise.resolve('');
    vi.setSystemTime(Date.now() + GIVE_UP_AFTER_MS);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await expect(failure).resolves.toMatchObject({ code: 'MESSAGE_FAILED' });
    expect(sentTexts(chat)).toEqual(['lost']);
  });

  it('takes a message from a listener of the first state', async () => {
    serveSession(webSessionBootstrap({ modality: 'text' }));
    const call = createCall();
    let sent: Promise<void> | undefined;

    calls.push(call);
    call.on('state', () => {
      sent ??= call.sendMessage('first');
    });
    await call.start(TEXT);
    await sent;
    expect(sentTexts({ room: lastRoom() })).toEqual(['first']);
  });

  it('sends a message before the one a transcript listener answers it with', async () => {
    const chat = await liveChat();
    let second: Promise<void> | undefined;

    chat.call.on('transcript', ({ text }) => {
      if (text === 'one' && !second) second = chat.call.sendMessage('two');
    });
    await chat.call.sendMessage('one');
    await second;
    expect(sentTexts(chat)).toEqual(['one', 'two']);
  });

  it('counts a message the agent sent back as sent, though its answer was lost', async () => {
    const chat = await liveChat();

    behavior.rpc = () => Promise.reject(RpcError.builtIn('RESPONSE_TIMEOUT'));
    const sent = chat.call.sendMessage('hi');

    await flush();
    const { id } = JSON.parse(rpcCalls(chat, 'waylo.message')[0]?.payload ?? '{}');

    sendLine(chat, id, 0, 'hi', USER);
    await vi.advanceTimersByTimeAsync(GIVE_UP_AFTER_MS);
    await expect(sent).resolves.toBeUndefined();
    expect(shown(chat.lines)).toEqual(['user: hi']);
  });

  it('rejects at once where the session takes no messages', async () => {
    const chat = await liveChat();

    chat.room.localParticipant.permissions.canPublishData = false;
    await expect(wayloVoiceErrorFrom(chat.call.sendMessage('hi'))).resolves.toMatchObject({
      cause: { message: 'This session takes no messages.' },
      code: 'MESSAGE_FAILED',
    });
    expect(sentTexts(chat)).toEqual([]);
  });

  it('rejects an unsent message when the chat ends, and any before or after it', async () => {
    const idle = createCall();

    await expect(wayloVoiceErrorFrom(idle.sendMessage('hi'))).resolves.toMatchObject({
      code: 'MESSAGE_FAILED',
    });

    const chat = await liveChat();

    behavior.rpc = () => deferred<string>().promise;
    const unsent = wayloVoiceErrorFrom(chat.call.sendMessage('hi'));

    await flush();
    await chat.call.stop();
    await expect(unsent).resolves.toMatchObject({ code: 'MESSAGE_FAILED' });
    await expect(wayloVoiceErrorFrom(chat.call.sendMessage('hi'))).resolves.toMatchObject({
      code: 'MESSAGE_FAILED',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an empty or too long message with RangeError', async () => {
    const { call, lines } = await liveChat();

    await expect(call.sendMessage(' ')).rejects.toThrow(RangeError);
    await expect(call.sendMessage('x'.repeat(4001))).rejects.toThrow(RangeError);
    expect(lines).toEqual([]);
  });

  it('works during a voice call', async () => {
    const chat = await activeCall();

    calls.push(chat.call);
    await chat.call.sendMessage('my email is a@example.test');
    expect(sentTexts(chat)).toEqual(['my email is a@example.test']);
    expect(shown(chat.lines)).toEqual(['user: my email is a@example.test …']);
  });
});

describe('a chat after a network drop', () => {
  it('asks for every line again after joining and after each reconnect', async () => {
    const chat = await liveChat();

    expect(rpcCalls(chat, 'waylo.resume')).toHaveLength(1);
    chat.room.emit('reconnecting');
    chat.room.emit('reconnected');
    await flush();
    expect(rpcCalls(chat, 'waylo.resume')).toHaveLength(2);
  });

  it('shows each line once, whole and in order, when the agent sends them again', async () => {
    const chat = await liveChat();

    sendLine(chat, 'A', 0, 'Hello');
    const cut = openLine(chat, 'B', 1);

    cut.push('We are open');
    await flush();
    cut.fail(senderLeft());
    chat.room.emit('reconnecting');
    chat.call.sendMessage('And Sunday?').catch(() => undefined);
    await flush();
    chat.room.emit('reconnected');

    expect(shown(chat.lines)).toEqual([
      'agent: Hello',
      'agent: We are open …',
      'user: And Sunday? …',
    ]);

    // What the drop lost arrives together with what was seen before.
    sendLine(chat, 'C', 2, 'Anything else?');
    sendLine(chat, 'A', 0, 'Hello');
    const again = openLine(chat, 'B', 1);

    again.push('We');
    await flush();
    expect(shown(chat.lines)[1]).toBe('agent: We are open …');
    again.push(' are open 8 to 5.');
    again.end({ 'lk.transcription_final': 'true' });
    await flush();

    expect(shown(chat.lines)).toEqual([
      'agent: Hello',
      'agent: We are open 8 to 5.',
      'agent: Anything else?',
      'user: And Sunday? …',
    ]);
    expect(chat.errors).toEqual([]);
    expect(chat.lines.filter(line => line.final && line.text === 'Hello')).toHaveLength(1);
  });

  it('is connected again once the agent answers, when only the browser saw the drop', async () => {
    const { call } = await liveChat();

    globalThis.dispatchEvent(new Event('offline'));
    expect(call.getState().connection).toBe('reconnecting');
    behavior.rpc = () => Promise.reject(RpcError.builtIn('CONNECTION_TIMEOUT'));
    globalThis.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(call.getState().connection).toBe('reconnecting');

    behavior.rpc = () => Promise.resolve('');
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(call.getState()).toMatchObject({ connection: 'connected', network: 'good' });
  });

  it('keeps showing the reconnect while LiveKit is still at it', async () => {
    const { call, room } = await liveChat();

    room.emit('reconnecting');
    globalThis.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(call.getState().connection).toBe('reconnecting');
  });

  it('reports TRANSCRIPT_FAILED when the lines never come', async () => {
    const { call, errors, room } = await liveChat();

    behavior.rpc = () => Promise.reject(new RpcError(REFUSED_CODES.notCaller, 'no'));
    room.emit('reconnected');
    await flush();
    expect(errors.map(error => error.code)).toEqual(['TRANSCRIPT_FAILED']);
    expect(call.getState().connection).toBe('connected');
  });
});
