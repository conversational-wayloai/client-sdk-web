import type {
  WayloVoice,
  WayloVoiceError,
  WayloVoiceStartOptions,
  WayloVoiceState,
  WayloVoiceTranscript,
} from '../../src/index.js';

import { behavior, flush, lastRoom } from './fake-room.js';
import { createCall, serveSession, START } from './fake-session-endpoint.js';
import { webSessionBootstrap } from './fixtures.js';

export async function activeCall(options: WayloVoiceStartOptions = START) {
  const call = createCall();
  const events = record(call);

  await call.start(options);
  const room = lastRoom();
  const agent = room.remoteParticipants.get('agent');

  if (!agent) throw new Error('no agent');

  return { agent, call, room, ...events };
}

/** A text chat whose agent has answered its first `waylo.resume`. */
export async function activeChat() {
  behavior.agentTracks = 0;
  serveSession(webSessionBootstrap({ modality: 'text' }));
  const chat = await activeCall({ ...START, modality: 'text' });

  await flush();

  return chat;
}

export function record(call: WayloVoice) {
  const errors: WayloVoiceError[] = [];
  const lines: WayloVoiceTranscript[] = [];
  const states: WayloVoiceState[] = [];

  call.on('error', error => errors.push(error));
  call.on('state', state => states.push(state));
  call.on('transcript', line => lines.push(line));

  return { errors, lines, states };
}
