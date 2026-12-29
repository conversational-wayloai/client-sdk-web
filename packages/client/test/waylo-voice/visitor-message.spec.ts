import { DisconnectReason } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WayloVoice, WayloVoiceStartOptions } from '../../src/index.js';
import { DEFAULT_VISITOR_MESSAGES } from '../../src/visitor-message.js';
import { activeCall, record } from '../__setup__/active-call.js';
import { everyErrorSurface, wayloVoiceErrorFrom } from '../__setup__/errors.js';
import { behavior, deferred, flush, lastRoom } from '../__setup__/fake-room.js';
import {
  createCall,
  serveSession,
  sessionEndpoint,
  START,
} from '../__setup__/fake-session-endpoint.js';
import { webSessionBootstrap } from '../__setup__/fixtures.js';

const TEXT = { ...START, modality: 'text' as const };
const OWN = { ended: 'We have to stop. Call us.', unavailable: 'Chat is off. Call us.' };

const calls: WayloVoice[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await Promise.all(calls.splice(0).map(call => call.stop()));
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function failedStart(options: WayloVoiceStartOptions = TEXT) {
  const call = createCall();

  calls.push(call);
  const error = await wayloVoiceErrorFrom(call.start(options));

  return { end: call.getState().end, error };
}

async function liveChat(session: { visitorMessages?: unknown } = { visitorMessages: OWN }) {
  behavior.agentTracks = 0;
  serveSession(webSessionBootstrap({ modality: 'text', ...session }));
  const chat = await activeCall(TEXT);

  calls.push(chat.call);
  await flush();

  return chat;
}

describe('a text chat that can’t start', () => {
  it.each([400, 402, 404, 409, 500, 502, 503])(
    'gives the endpoint’s message for HTTP %i, and no word of the status or the reason',
    async status => {
      serveSession(
        { error: { reason: 'insufficient_balance' }, visitorMessage: ' Please call us. ' },
        status,
      );
      const { end, error } = await failedStart();

      expect(end).toEqual({ error, status: 'failed', visitorMessage: 'Please call us.' });
      expect(error.code).toBe('CHAT_UNAVAILABLE');
      expect(error.cause).toBeUndefined();
      expect(everyErrorSurface(error)).not.toContain('balance');
      expect(`${error.message} ${JSON.stringify({ ...error })}`).not.toContain(String(status));
    },
  );

  it.each([
    ['an empty body', undefined],
    ['a blank message', { visitorMessage: '  ' }],
    ['a message that is not text', { visitorMessage: { html: '<b>x</b>' } }],
  ])('has its own message for %s', async (_label, body) => {
    serveSession(body, 502);

    await expect(failedStart()).resolves.toMatchObject({
      end: { visitorMessage: DEFAULT_VISITOR_MESSAGES.unavailable },
    });
  });

  it('has its own message when the body is not JSON', async () => {
    sessionEndpoint.respond = () => Promise.resolve(new Response('<html>', { status: 502 }));

    await expect(failedStart()).resolves.toMatchObject({
      end: { visitorMessage: DEFAULT_VISITOR_MESSAGES.unavailable },
      error: { code: 'CHAT_UNAVAILABLE' },
    });
  });

  it('cuts a message that is far too long', async () => {
    serveSession({ visitorMessage: '😊'.repeat(2000) }, 503);

    const { end } = await failedStart();

    expect(end?.visitorMessage).toBe('😊'.repeat(500));
  });

  it('has its own message when the endpoint can’t be reached', async () => {
    sessionEndpoint.respond = () => Promise.reject(new TypeError('Failed to fetch'));

    await expect(failedStart()).resolves.toMatchObject({
      end: { visitorMessage: DEFAULT_VISITOR_MESSAGES.unavailable },
      error: { code: 'CONNECTION_FAILED' },
    });
  });

  it('leaves the words to the host when the visitor is offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    sessionEndpoint.respond = () => Promise.reject(new TypeError('Failed to fetch'));

    const { end } = await failedStart();

    expect(end?.status).toBe('failed');
    expect(end).not.toHaveProperty('visitorMessage');
  });

  it.each([
    [401, 'AUTH_REQUIRED'],
    [403, 'ACCESS_DENIED'],
  ])(
    'leaves the words to the host for HTTP %i, unless the endpoint sent some',
    async (...arguments_) => {
      const [status, code] = arguments_;

      serveSession({ error: 'no' }, status);
      const silent = await failedStart();

      expect(silent.error.code).toBe(code);
      expect(silent.end).not.toHaveProperty('visitorMessage');

      serveSession({ visitorMessage: 'Members only.' }, status);
      await expect(failedStart()).resolves.toMatchObject({
        end: { visitorMessage: 'Members only.' },
      });
    },
  );

  it('says so for HTTP 429 too', async () => {
    serveSession({}, 429);

    await expect(failedStart()).resolves.toMatchObject({
      end: { visitorMessage: DEFAULT_VISITOR_MESSAGES.unavailable },
      error: { code: 'LIMIT_REACHED' },
    });
  });

  it('gives the session’s message when no agent comes', async () => {
    behavior.agent = 'later';
    serveSession(webSessionBootstrap({ modality: 'text', visitorMessages: OWN }));
    const call = createCall({ agentTimeoutMs: 1000 });

    calls.push(call);
    const failure = wayloVoiceErrorFrom(call.start(TEXT));

    await vi.advanceTimersByTimeAsync(1000);
    await expect(failure).resolves.toMatchObject({ code: 'AGENT_TIMEOUT' });
    expect(call.getState().end?.visitorMessage).toBe(OWN.unavailable);
  });

  it.each([
    [DisconnectReason.ROOM_DELETED, 'CHAT_UNAVAILABLE', OWN.unavailable],
    [DisconnectReason.SIGNAL_CLOSE, 'CONNECTION_LOST', undefined],
  ] as const)(
    'fails at once when the room goes while starting: %s',
    async (reason, code, message) => {
      behavior.agent = 'later';
      serveSession(webSessionBootstrap({ modality: 'text', visitorMessages: OWN }));
      const call = createCall();

      calls.push(call);
      const failure = wayloVoiceErrorFrom(call.start(TEXT));

      await flush();
      lastRoom().emit('disconnected', reason);
      await expect(failure).resolves.toMatchObject({ code });
      expect(call.getState().end?.visitorMessage).toBe(message);
    },
  );

  it('does not wait for an agent in a room that is gone already', async () => {
    const connected = deferred();

    behavior.agent = 'later';
    behavior.connect = () => connected.promise;
    serveSession(webSessionBootstrap({ modality: 'text', visitorMessages: OWN }));
    const call = createCall();

    calls.push(call);
    const failure = wayloVoiceErrorFrom(call.start(TEXT));

    await flush();
    const room = lastRoom();

    Object.defineProperty(room, 'state', { get: () => 'disconnected', set: () => undefined });
    connected.resolve();
    await expect(failure).resolves.toMatchObject({ code: 'CHAT_UNAVAILABLE' });
    expect(call.getState().end?.visitorMessage).toBe(OWN.unavailable);
  });

  it('says nothing when the visitor cancels', async () => {
    const call = createCall();
    const failure = wayloVoiceErrorFrom(call.start(TEXT));

    await call.stop();
    await expect(failure).resolves.toMatchObject({ code: 'CANCELLED' });
    expect(call.getState().end).not.toHaveProperty('visitorMessage');
  });
});

describe('a text chat that has to stop', () => {
  it.each([
    ['failed', undefined, 'failed'],
    ['completed', 'max_duration', 'completed'],
    ['completed', 'a_reason_from_a_newer_agent', 'completed'],
  ])('gives the session’s message: %s, %s', async (session_status, reason, status) => {
    const { call, room } = await liveChat();

    room.setAttributes('agent', {
      session_status,
      ...(reason && { session_end_reason: reason }),
    });
    room.emit('disconnected', DisconnectReason.ROOM_DELETED);
    await flush();

    expect(call.getState().end).toMatchObject({ status, visitorMessage: OWN.ended });
  });

  it.each([
    ['the site’s own server ends it', DisconnectReason.PARTICIPANT_REMOVED, 'client_end'],
    ['the visitor leaves the page', DisconnectReason.CLIENT_INITIATED, 'caller_hangup'],
  ] as const)('is a normal end when %s', async (_label, disconnect, reason) => {
    const { call, room } = await liveChat();

    room.emit('disconnected', disconnect);
    await flush();

    expect(call.getState().end).toEqual({ reason, status: 'completed' });
  });

  it('gives it when the room closes and nobody says why', async () => {
    const { call, room } = await liveChat();

    room.emit('disconnected', DisconnectReason.ROOM_DELETED);
    await flush();

    expect(call.getState().end).toMatchObject({
      error: { code: 'AGENT_LEFT' },
      status: 'failed',
      visitorMessage: OWN.ended,
    });
  });

  it('gives it, and does not blame the connection, when the agent is gone after a reconnect', async () => {
    const { call, room } = await liveChat();

    room.emit('reconnecting');
    room.remoteParticipants.clear();
    room.emit('reconnected');
    await vi.advanceTimersByTimeAsync(5000);

    expect(call.getState().end).toMatchObject({
      error: { code: 'AGENT_LEFT' },
      visitorMessage: OWN.ended,
    });
  });

  it.each([
    'agent_end',
    'caller_goodbye',
    'caller_hangup',
    'caller_inactive',
    'caller_objected',
    'client_end',
    'connection_lost',
  ])('says nothing after an ordinary end: %s', async session_end_reason => {
    const { call, room } = await liveChat();

    room.setAttributes('agent', { session_end_reason, session_status: 'completed' });
    room.emit('disconnected', DisconnectReason.ROOM_DELETED);
    await flush();

    expect(call.getState().end).toEqual({ reason: session_end_reason, status: 'completed' });
  });

  it('says nothing when the visitor ends it', async () => {
    const { call } = await liveChat();

    await call.stop();
    expect(call.getState().end).toEqual({ reason: 'caller_hangup', status: 'completed' });
  });

  it('leaves the words to the host when the visitor’s connection drops', async () => {
    const { call, room } = await liveChat();

    room.emit('disconnected', DisconnectReason.SIGNAL_CLOSE);
    await flush();

    expect(call.getState().end).toMatchObject({ error: { code: 'CONNECTION_LOST' } });
    expect(call.getState().end).not.toHaveProperty('visitorMessage');
  });

  it.each([
    {},
    { visitorMessages: null },
    { visitorMessages: 'text' },
    { visitorMessages: { ended: 5 } },
  ])('has its own message when the session carries none: %j', async session => {
    const { call, room } = await liveChat(session);

    room.emit('disconnected', DisconnectReason.ROOM_DELETED);
    await flush();

    expect(call.getState().end?.visitorMessage).toBe(DEFAULT_VISITOR_MESSAGES.ended);
  });
});

describe('a voice call', () => {
  it('never carries one, and never reads the body of a refusal', async () => {
    const json = vi.fn();

    sessionEndpoint.respond = () =>
      Promise.resolve({ json, ok: false, status: 502 } as unknown as Response);
    const { end, error } = await failedStart(START);

    expect(error).toMatchObject({ cause: { status: 502 }, code: 'CONNECTION_FAILED' });
    expect(end).not.toHaveProperty('visitorMessage');
    expect(json).not.toHaveBeenCalled();
  });

  it('still ends as completed when its room is deleted', async () => {
    serveSession(webSessionBootstrap());
    const { call, room } = await activeCall();
    const { errors } = record(call);

    calls.push(call);
    room.emit('disconnected', DisconnectReason.ROOM_DELETED);
    await flush();

    expect(call.getState().end).toEqual({ status: 'completed' });
    expect(errors).toEqual([]);
  });
});
