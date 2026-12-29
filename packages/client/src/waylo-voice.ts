import {
  ConnectionState,
  DeviceUnsupportedError,
  type DisconnectReason,
  type LocalAudioTrack,
  type LocalTrack,
  type Participant,
  type RemoteParticipant,
  Room,
  type RoomConnectOptions,
  RoomEvent,
  type RoomEventCallbacks,
  supportsAudioOutputSelection,
  Track,
  TrackEvent,
  type TrackPublication,
} from 'livekit-client';

import { abortable } from './abortable.js';
import { findAgent, waitForAgent } from './agent.js';
import {
  type ConnectionHealth,
  ConnectionMonitor,
  type ConnectionStats,
  readConnectionStats,
} from './connection-monitor.js';
import {
  DEFAULT_DEVICE_ID,
  enumerateMediaDevices,
  findDefaultDevice,
  hasSpeaker,
  isDefaultUnlisted,
  isDeviceGone,
  listDevices,
  requireDeviceId,
} from './devices.js';
import { Emitter } from './emitter.js';
import { WayloVoiceError } from './errors.js';
import {
  disconnectCause,
  isMissingDevice,
  toConnectError,
  toMicrophoneError,
  toWayloVoiceError,
} from './livekit-errors.js';
import { AgentCalls, createMessageId, requireMessage } from './messages.js';
import { MicrophoneLevel } from './microphone-level.js';
import { RemoteAudio } from './remote-audio.js';
import { fetchSession, type SessionHeaders, type SessionRequest } from './session-endpoint.js';
import {
  type CallPhase,
  chatEndReason,
  decideAgentLeft,
  decideDisconnect,
  LOST_DISCONNECT_REASONS,
  readSessionOutcome,
  type SessionEndReason,
  type SessionOutcome,
} from './session-outcome.js';
import { isSessionExpired, SESSION_MODALITIES, type WebSessionBootstrap } from './session.js';
import {
  INITIAL_STATE,
  mergeState,
  toAgentState,
  toNetwork,
  toStage,
  type WayloVoiceDevices,
  type WayloVoiceEnd,
  type WayloVoiceEvents,
  type WayloVoiceListDevicesOptions,
  type WayloVoiceNetwork,
  type WayloVoiceState,
  type WayloVoiceTranscript,
  worseNetwork,
} from './state.js';
import { agentStepsReached, CallTimer, type TimingStep } from './timings.js';
import { listenToTranscripts, TRANSCRIPTION_TOPIC, type TypedLines } from './transcripts.js';
import {
  DEFAULT_VISITOR_MESSAGES,
  isOrdinaryEnd,
  isVisitorsOwn,
  readVisitorMessages,
  type VisitorMessages,
} from './visitor-message.js';

interface CallInspection {
  readonly error: WayloVoiceError | undefined;
  onPhase(listener: (phase: CallPhase) => void): () => void;
  readonly phase: CallPhase;
}

interface PhaseEvents extends Record<string, unknown> {
  phase: CallPhase;
}

/** Options for `start()`. */
export type WayloVoiceStartOptions = SessionRequest;

/** Options for `new WayloVoice()`. */
export interface WayloVoiceOptions {
  /** How long `start()` waits for the agent to be ready before failing with `AGENT_TIMEOUT`. Default 20 s. */
  agentTimeoutMs?: number;
  /** Extra headers for the session endpoint, e.g. `Authorization`. Called once per `start()`; never logged. */
  headers?: SessionHeaders;
  /** Same-origin backend route that checks your login and returns the `POST /sessions/web` response. */
  sessionEndpoint: string;
}

const DEFAULT_AGENT_TIMEOUT_MS = 20_000;
const RECONNECT_AGENT_TIMEOUT_MS = 5000;

// LiveKit's server score can dip for a moment on a tiny blip; only a dip that lasts is shown.
export const POOR_QUALITY_AFTER_MS = 2000;
const AGENT_LEFT = 'Agent left the room unexpectedly.';
const ROOM_DISCONNECTED = 'Room disconnected.';
const NO_AGENT_AFTER_RECONNECT = 'No agent in the room after reconnecting.';
const RECONNECTING_TOO_LONG = 'Reconnecting took too long.';
const NOT_LIVE = 'The call has not started or has ended.';

let inspectInternals: (call: WayloVoice) => CallInspection;

/** One single-use voice call or text chat. Safe to create on page load. */
export class WayloVoice {
  static {
    inspectInternals = call => ({
      get error() {
        return call.#error;
      },
      onPhase: listener => call.#phaseEvents.on('phase', listener),
      get phase() {
        return call.#phase;
      },
    });
  }

  readonly #agentTimeoutMs: number;
  readonly #headers: SessionHeaders | undefined;
  readonly #sessionEndpoint: string;
  readonly #audio = new RemoteAudio();
  readonly #microphoneLevel = new MicrophoneLevel();
  readonly #phaseEvents = new Emitter<PhaseEvents>();
  readonly #events = new Emitter<WayloVoiceEvents>();
  // Aborted when the room is released; ends open transcript streams and unsent messages.
  readonly #releaseAbort = new AbortController();
  readonly #cleanups: (() => void)[] = [];
  readonly #timer = new CallTimer();
  #deviceChanges: Promise<void> = Promise.resolve();
  #muteCalls: Promise<void> = Promise.resolve();
  #microphoneChoice: string | undefined;
  #speakerChoice: string | undefined;
  readonly #systemDefaults = new Map<MediaDeviceKind, string>();
  #phase: CallPhase = 'idle';
  #state: WayloVoiceState = INITIAL_STATE;
  #ending = false;
  #closed = false;
  #muted = false;
  #isMicrophoneMissing = false;
  #isTextChat = false;
  #visitorMessages: VisitorMessages = DEFAULT_VISITOR_MESSAGES;
  /** What the session endpoint said when it refused a chat. */
  #refusalMessage: string | undefined;
  #hasAgentSpoken = false;
  #error: WayloVoiceError | undefined;
  #room: Room | undefined;
  #agent: RemoteParticipant | undefined;
  #agentCalls: AgentCalls | undefined;
  #typedLines: TypedLines | undefined;
  #outcome: SessionOutcome | null = null;
  #isConnected = false;
  #isReconnecting = false;
  #quality: WayloVoiceNetwork = 'good';
  #pendingQuality: WayloVoiceNetwork = 'good';
  #qualityTimer: ReturnType<typeof setTimeout> | undefined;
  #health: ConnectionHealth = { isReconnecting: false, isUnstable: false };
  #monitor: ConnectionMonitor | undefined;
  #startAbort: AbortController | undefined;
  #agentCheck: AbortController | undefined;
  #startSettled: Promise<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  #releasePromise: Promise<void> | undefined;

  /** The microphones and speakers to offer. Asks for the microphone only with `requestPermission`. */
  static listDevices(options?: WayloVoiceListDevicesOptions): Promise<WayloVoiceDevices> {
    return listDevices(options);
  }

  /** Throws `RangeError` for invalid options. */
  constructor(options: WayloVoiceOptions) {
    this.#sessionEndpoint = requireSessionEndpoint(options?.sessionEndpoint);
    this.#headers = requireHeaders(options.headers);
    this.#agentTimeoutMs = requireAgentTimeoutMs(options.agentTimeoutMs);
  }

  /**
   * Connects and resolves once the agent is ready. Call it from a click so audio can play. With
   * `modality: 'text'` it starts a chat: no microphone and no audio.
   */
  start(options: WayloVoiceStartOptions): Promise<void> {
    let request: SessionRequest;

    try {
      request = requireStartOptions(options);
    } catch (error) {
      return Promise.reject(error);
    }

    if (this.#phase !== 'idle') return Promise.reject(new WayloVoiceError('ALREADY_STARTED'));
    this.#isTextChat = request.modality === 'text';
    this.#setPhase('starting');
    const started = this.#startCall(request);

    // stop() only waits for start() to settle; the caller of start() gets the rejection.
    this.#startSettled = started.then(
      () => undefined,
      () => undefined,
    );

    return started;
  }

  /** Hangs up and releases the room, microphone and audio elements. Safe to call at any time. */
  async stop(): Promise<void> {
    await this.#stopOnce();
    this.#room = undefined;
    this.#agent = undefined;
  }

  /**
   * Sends a typed message, in a text chat or during a voice call. It arrives at once as a
   * `transcript` line and resolves when the agent has it. It is sent again after a dropped
   * connection, and rejects with `MESSAGE_FAILED` when it can't be delivered.
   */
  async sendMessage(text: string): Promise<void> {
    const message = requireMessage(text);

    if (this.#phase === 'starting') {
      // A listener may call this while start() is still in its first lines.
      await Promise.resolve();
      await this.#startSettled;
    }

    const calls = this.#agentCalls;
    const lines = this.#typedLines;

    if (this.#phase !== 'active' || !calls || !lines) {
      throw new WayloVoiceError('MESSAGE_FAILED', new Error(NOT_LIVE));
    }

    const id = createMessageId();

    // Queued first: a listener of the line below may send a message of its own.
    const sent = calls.sendMessage(id, message);

    lines.add(id, message);

    try {
      await sent;
    } catch (error) {
      if (!lines.fail(id, message)) return;
      throw isMessageFailed(error) ? error : new WayloVoiceError('MESSAGE_FAILED', error);
    }
  }

  /** The current state. A new frozen object whenever something changes. */
  getState(): WayloVoiceState {
    return this.#state;
  }

  /** The visitor's live mic level, 0 to 1; 0 unless `microphone` is `on`. Cheap to poll every frame. */
  getMicrophoneLevel(): number {
    const room = this.#room;
    const track = room && microphoneTrack(room);

    if (this.#ending || this.#state.microphone !== 'on' || !track) return 0;

    return this.#microphoneLevel.read(track as LocalAudioTrack);
  }

  /** Adds a listener and returns a function that removes it. */
  on<E extends keyof WayloVoiceEvents>(
    event: E,
    listener: (payload: WayloVoiceEvents[E]) => void,
  ): () => void {
    return this.#events.on(event, listener);
  }

  /** Removes a listener added with `on()`. */
  off<E extends keyof WayloVoiceEvents>(
    event: E,
    listener: (payload: WayloVoiceEvents[E]) => void,
  ): void {
    this.#events.off(event, listener);
  }

  /**
   * Mutes or unmutes the mic, even before `start()`. The last call wins; it resolves once the mic
   * matches it. Unmuting can reject with a mic error.
   */
  async setMuted(muted: boolean): Promise<void> {
    if (typeof muted !== 'boolean') throw new RangeError('muted must be a boolean.');
    if (this.#ending) return;
    this.#muted = muted;
    const room = this.#room;

    // Without a published mic, the flag applies when it is published.
    if (!room || !microphoneTrack(room)) return;

    await this.#requestMuted(room, muted);
  }

  // A mute never waits for a device switch: a mic LiveKit restarts meanwhile comes up disabled.
  // An unmute does, so it never reopens the mic alongside a switch.
  #requestMuted(room: Room, muted: boolean): Promise<void> {
    const apply = () => this.#queueMuteCall(room);

    return muted ? apply() : this.#queueChange(apply);
  }

  // One LiveKit mute or unmute at a time, each applying the latest request.
  #queueMuteCall(room: Room): Promise<void> {
    const applied = this.#muteCalls.then(() => this.#applyMuted(room));

    this.#muteCalls = applied.catch(() => undefined);

    return applied;
  }

  async #applyMuted(room: Room): Promise<void> {
    const muted = this.#muted;
    const track = microphoneTrack(room);

    if (this.#ending || !track || track.isMuted === muted) {
      this.#syncMicrophone(room);

      return;
    }

    const previous = muted ? undefined : await track.getDeviceId(false);

    try {
      await room.localParticipant.setMicrophoneEnabled(!muted);
    } catch (error) {
      if (this.#muted === muted) this.#muted = !muted;
      // An unmute that opens a mic chosen while muted fails after LiveKit stopped the old one.
      if (!this.#ending && previous) await reopenMicrophone(room, previous);
      throw toMicrophoneError(error, []);
    } finally {
      this.#syncMicrophone(room);
    }
  }

  /**
   * Uses this microphone, even before `start()`. Rejects with a mic error when it can't be opened;
   * the call then keeps a working microphone where it can.
   */
  setMicrophoneDevice(deviceId: string): Promise<void> {
    return this.#queueDeviceChange(deviceId, () => this.#switchMicrophone(deviceId));
  }

  /** Uses this speaker, even before `start()`. Rejects with `SPEAKER_UNAVAILABLE` where unsupported. */
  setSpeakerDevice(deviceId: string): Promise<void> {
    return this.#queueDeviceChange(deviceId, () => this.#switchSpeaker(deviceId));
  }

  /** Sets the agent's volume, 0 to 1, for every audio track now and later. */
  setVolume(volume: number): void {
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
      throw new RangeError('volume must be a number from 0 to 1.');
    }

    if (this.#ending || volume === this.#state.volume) return;
    this.#audio.setVolume(volume);
    this.#updateState({ volume });
  }

  /** Lets the browser play the agent's audio when `playback` is `blocked`. Call it from a click. */
  async resumeAudio(): Promise<void> {
    const room = this.#room;

    if (this.#ending || !room) return;
    await room.startAudio().catch(() => undefined);
    this.#syncPlayback(room);
  }

  #queueDeviceChange(deviceId: string, change: () => Promise<void>): Promise<void> {
    try {
      requireDeviceId(deviceId);
    } catch (error) {
      return Promise.reject(error);
    }

    return this.#queueChange(change);
  }

  #queueChange(change: () => Promise<void>): Promise<void> {
    const changed = this.#deviceChanges.then(change);

    this.#deviceChanges = changed.catch(() => undefined);

    return changed;
  }

  async #switchMicrophone(deviceId: string): Promise<void> {
    if (this.#ending) return;
    this.#microphoneChoice = deviceId;
    const room = this.#room;

    if (!room || !microphoneTrack(room)) {
      this.#updateState({ microphoneDeviceId: deviceId });

      return;
    }

    const previous = room.getActiveDevice('audioinput') ?? DEFAULT_DEVICE_ID;

    try {
      // A restart attaches the new mic to the sender before disabling it. A muted LiveKit track
      // only keeps the device for the next unmute, so let a queued mute land first.
      if (this.#muted) await this.#muteCalls;
      const isBrowserDefault =
        deviceId === DEFAULT_DEVICE_ID &&
        isDefaultUnlisted(await enumerateMediaDevices(), 'audioinput');

      // Exact: Chrome ignores a preferred device id when it can open the default one.
      await (isBrowserDefault
        ? room.switchActiveDevice('audioinput', deviceId, false)
        : room.switchActiveDevice('audioinput', deviceId));
    } catch (error) {
      // LiveKit stops the old track before opening the new one, so open the previous one again.
      if (!this.#ending) await reopenMicrophone(room, previous);
      throw toMicrophoneError(error, []);
    } finally {
      this.#syncMicrophone(room);
    }

    this.#updateState({ microphoneDeviceId: deviceId });
  }

  async #switchSpeaker(deviceId: string): Promise<void> {
    if (this.#ending) return;
    if (!supportsAudioOutputSelection()) throw new WayloVoiceError('SPEAKER_UNAVAILABLE');
    this.#speakerChoice = deviceId;
    const room = this.#room;

    if (!room || !microphoneTrack(room)) {
      this.#updateState({ speakerDeviceId: deviceId });

      return;
    }

    if (!(await hasSpeaker(deviceId))) throw new WayloVoiceError('SPEAKER_UNAVAILABLE');

    try {
      await room.switchActiveDevice('audiooutput', deviceId);
      this.#audio.setSinkId(undefined);
    } catch (error) {
      throw new WayloVoiceError('SPEAKER_UNAVAILABLE', error);
    }
  }

  // A chosen device stays until it is gone, then the system default; the default follows the system.
  async #followDevices(room: Room): Promise<void> {
    if (this.#ending || !microphoneTrack(room)) return;
    const { devices, microphoneMoved, speakerMoved } = await this.#readSystemDefaults();

    await this.#followSpeaker(room, devices, speakerMoved);
    await this.#followMicrophone(room, devices, microphoneMoved);
  }

  async #readSystemDefaults(): Promise<{
    devices: MediaDeviceInfo[];
    microphoneMoved: boolean;
    speakerMoved: boolean;
  }> {
    const devices = await enumerateMediaDevices();
    const microphoneMoved = this.#rememberDefault(devices, 'audioinput');
    const speakerMoved = this.#rememberDefault(devices, 'audiooutput');

    return { devices, microphoneMoved, speakerMoved };
  }

  #rememberDefault(devices: readonly MediaDeviceInfo[], kind: MediaDeviceKind): boolean {
    const deviceId = findDefaultDevice(devices, kind)?.deviceId;

    if (deviceId === undefined) return false;
    const previous = this.#systemDefaults.get(kind);

    this.#systemDefaults.set(kind, deviceId);

    return previous !== undefined && previous !== deviceId;
  }

  async #followMicrophone(
    room: Room,
    devices: readonly MediaDeviceInfo[],
    defaultMoved: boolean,
  ): Promise<void> {
    const isLive = microphoneTrack(room)?.mediaStreamTrack.readyState === 'live';
    const wasMissing = this.#isMicrophoneMissing;

    // LiveKit mutes an unmuted mic it can't restart, so the device list decides, not the mute.
    this.#isMicrophoneMissing = !isLive && !devices.some(device => device.kind === 'audioinput');

    if (this.#isMicrophoneMissing) {
      this.#syncMicrophone(room);
      if (!wasMissing) this.#emitError(new WayloVoiceError('MICROPHONE_UNAVAILABLE'));

      return;
    }

    if (isDeviceGone(devices, 'audioinput', this.#microphoneChoice)) {
      this.#microphoneChoice = DEFAULT_DEVICE_ID;
    }

    const target = this.#microphoneChoice ?? DEFAULT_DEVICE_ID;
    const active = room.getActiveDevice('audioinput') ?? DEFAULT_DEVICE_ID;
    const isOnTarget =
      target === DEFAULT_DEVICE_ID && isDefaultUnlisted(devices, 'audioinput')
        ? !isDeviceGone(devices, 'audioinput', active)
        : active === target;

    if (isLive && isOnTarget && !(target === DEFAULT_DEVICE_ID && defaultMoved)) return;
    await this.#switchMicrophone(target);
  }

  async #followSpeaker(
    room: Room,
    devices: readonly MediaDeviceInfo[],
    defaultMoved: boolean,
  ): Promise<void> {
    if (!supportsAudioOutputSelection()) return;

    if (isDeviceGone(devices, 'audiooutput', this.#speakerChoice)) {
      this.#speakerChoice = DEFAULT_DEVICE_ID;
    }

    const target = this.#speakerChoice ?? DEFAULT_DEVICE_ID;
    // Without a 'default' sink, the browser and LiveKit move audio off a gone speaker by themselves.
    const followsBrowser =
      target === DEFAULT_DEVICE_ID && isDefaultUnlisted(devices, 'audiooutput');

    if (!followsBrowser && (room.getActiveDevice('audiooutput') ?? DEFAULT_DEVICE_ID) !== target) {
      await room.switchActiveDevice('audiooutput', target).catch(() => undefined);
      this.#audio.setSinkId(undefined);
    }

    if (this.#speakerChoice !== undefined) this.#updateState({ speakerDeviceId: target });

    // Setting the same 'default' sink again is a no-op, so name the device behind it.
    if (target === DEFAULT_DEVICE_ID && defaultMoved) {
      this.#audio.setSinkId(findDefaultDevice(devices, 'audiooutput')?.deviceId);
    }
  }

  #stopOnce(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;

    if (!this.#isLive()) return this.#releasePromise ?? Promise.resolve();

    this.#stopPromise = (async () => {
      const wasActive = this.#phase === 'active';

      this.#startAbort?.abort(new WayloVoiceError('CANCELLED'));
      this.#ending = true;
      this.#setPhase('stopping');
      await this.#releaseRoom();
      await this.#startSettled;
      this.#setPhase('stopped');
      this.#close(
        wasActive ? completedEnd('caller_hangup') : failedEnd(new WayloVoiceError('CANCELLED')),
      );
    })();

    return this.#stopPromise;
  }

  async #startCall(request: SessionRequest): Promise<void> {
    const startAbort = new AbortController();
    const { signal } = startAbort;
    let secrets: string[] = [];
    let microphone: Promise<LocalTrack> | undefined;

    this.#startAbort = startAbort;

    try {
      const room = this.#createRoom();
      const requested = this.#microphoneChoice;

      if (!this.#isTextChat) {
        microphone = openMicrophone(room, requested);
        microphone.catch((error: unknown) => startAbort.abort(error));
        microphone.then(() => this.#markTiming('microphoneOpenMs')).catch(() => undefined);
      }

      const session = await this.#openSession(request, signal);

      secrets = secretsFrom(session);
      this.#markTiming('sessionReadyMs');

      await this.#connect(room, session, signal, secrets);
      this.#isConnected = true;
      signal.throwIfAborted();

      // Closed before anyone was listening for it; waiting for an agent would only time out.
      if (this.#isTextChat && room.state === ConnectionState.Disconnected) {
        throw chatUnavailable(undefined);
      }

      this.#markTiming('connectedMs');

      if (microphone) await this.#startAudio(room, microphone, requested, signal, secrets);
      this.#agent = await waitForAgent(room, this.#agentTimeoutMs, signal);
      signal.throwIfAborted();

      this.#syncAgent(room);
      this.#setPhase('active');
      if (this.#isTextChat) this.#catchUp();
    } catch (error) {
      microphone?.then(track => track.stop()).catch(() => undefined);
      throw await this.#startFailure(error, signal, secrets);
    }
  }

  #createRoom(): Room {
    // Audio-only call: adaptive stream and dynacast only manage video layers.
    const room = new Room({ adaptiveStream: false, dynacast: false });

    this.#room = room;
    this.#agentCalls = new AgentCalls(room, this.#releaseAbort.signal);
    // Before any await, so it still counts as the click gesture for autoplay.
    if (!this.#isTextChat) room.startAudio().catch(() => undefined);
    this.#listenToRoom(room);

    return room;
  }

  async #startAudio(
    room: Room,
    microphone: Promise<LocalTrack>,
    requested: string | undefined,
    signal: AbortSignal,
    secrets: readonly string[],
  ): Promise<void> {
    await this.#enableMicrophone(room, microphone, requested, signal, secrets);
    signal.throwIfAborted();
    this.#markTiming('microphoneReadyMs');
    // After the mic: some browsers list speakers only once the mic is allowed.
    await this.#queueChange(async () => {
      await this.#applySpeaker(room);
      await this.#readSystemDefaults();
    });

    this.#attachSubscribedAudio(room);
  }

  // LiveKit only logs a speaker it can't use; a gone one falls back to the default, like the mic.
  async #applySpeaker(room: Room): Promise<void> {
    const deviceId = this.#state.speakerDeviceId;

    if (deviceId === undefined) return;

    if (await hasSpeaker(deviceId)) {
      await room.switchActiveDevice('audiooutput', deviceId).catch(() => undefined);
    } else {
      this.#speakerChoice = DEFAULT_DEVICE_ID;
      this.#updateState({ speakerDeviceId: DEFAULT_DEVICE_ID });
    }
  }

  async #openSession(request: SessionRequest, signal: AbortSignal): Promise<WebSessionBootstrap> {
    const session = await abortable(
      fetchSession(this.#sessionEndpoint, request, this.#headers, signal, message => {
        this.#refusalMessage = message;
      }),
      signal,
    );

    this.#visitorMessages = readVisitorMessages(session.visitorMessages);
    if (isSessionExpired(session)) throw new WayloVoiceError('SESSION_EXPIRED');
    if (typeof session.sessionId === 'string') this.#updateState({ sessionId: session.sessionId });

    return session;
  }

  async #startFailure(
    error: unknown,
    signal: AbortSignal,
    secrets: readonly string[],
  ): Promise<WayloVoiceError> {
    const { reason } = signal;

    if (reason instanceof WayloVoiceError && reason.code === 'CANCELLED') return reason;
    const failure = toWayloVoiceError(error, secrets);

    await this.#fail(failure);

    return failure;
  }

  #connect(
    room: Room,
    session: WebSessionBootstrap,
    signal: AbortSignal,
    secrets: readonly string[],
  ): Promise<void> {
    // LiveKit advertises no relay here; the issued TURN is the only path through symmetric NAT.
    const options: RoomConnectOptions = session.turn
      ? { rtcConfig: { iceServers: [session.turn], iceTransportPolicy: 'relay' } }
      : {};

    if (this.#isTextChat) options.autoSubscribe = false;

    return abortableStep(
      room.connect(session.livekitUrl, session.participantToken, options),
      signal,
      error => toConnectError(error, secrets),
    );
  }

  async #enableMicrophone(
    room: Room,
    microphone: Promise<LocalTrack>,
    requested: string | undefined,
    signal: AbortSignal,
    secrets: readonly string[],
  ): Promise<void> {
    const track = await abortableStep(
      this.#publishMicrophone(room, microphone, signal),
      signal,
      error => toWayloVoiceError(error, secrets),
    );

    // setMuted() during publishTrack only stored the flag; apply it now.
    if (this.#muted !== track.isMuted) await (this.#muted ? track.mute() : track.unmute());

    this.#watchMicrophone(room, track);
    this.#syncMicrophone(room);
    const chosen = this.#microphoneChoice;

    if (chosen !== undefined && chosen !== requested) {
      await this.#queueDeviceChange(chosen, () => this.#switchMicrophone(chosen)).catch(
        (error: unknown) => this.#emitError(toWayloVoiceError(error, secrets)),
      );
    }
  }

  // What setMicrophoneEnabled(true) does, with a mute applied between getUserMedia and publishing.
  async #publishMicrophone(
    room: Room,
    microphone: Promise<LocalTrack>,
    signal: AbortSignal,
  ): Promise<LocalTrack> {
    const track = await microphone;

    // getUserMedia finishes even after cancel; never publish then. #startCall stops the track.
    signal.throwIfAborted();
    if (this.#muted) await track.mute();
    await room.localParticipant.publishTrack(track);
    signal.throwIfAborted();

    return track;
  }

  #watchMicrophone(room: Room, track: LocalTrack): void {
    const onEnded = () => {
      this.#syncMicrophone(room);
      this.#queueDeviceFollow(room);
    };

    const onRestarted = () => this.#syncMicrophone(room);

    const onUnmuted = () => {
      // LiveKit enables the mic as its unmute ends; a mute pressed meanwhile is queued behind it.
      const unmuted = microphoneTrack(room);

      if (this.#muted && unmuted) unmuted.mediaStreamTrack.enabled = false;
    };

    track.on(TrackEvent.Ended, onEnded);
    track.on(TrackEvent.Restarted, onRestarted);
    track.on(TrackEvent.Unmuted, onUnmuted);
    this.#cleanups.push(() => {
      track.off(TrackEvent.Ended, onEnded);
      track.off(TrackEvent.Restarted, onRestarted);
      track.off(TrackEvent.Unmuted, onUnmuted);
    });
  }

  #attachSubscribedAudio(room: Room): void {
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.track) this.#audio.attach(publication.track);
      }
    }

    this.#syncPlayback(room);
  }

  #listenToRoom(room: Room): void {
    this.#listenToTranscripts(room);
    this.#listenToConnection(room);
    this.#listenToAgent(room);
    if (this.#isTextChat) return;
    this.#listenToAudio(room);
    this.#listenToDevices(room);
  }

  #listenToTranscripts(room: Room): void {
    this.#typedLines = listenToTranscripts(room, this.#releaseAbort.signal, {
      getSessionId: () => this.#state.sessionId,
      onError: error => this.#emitError(error),
      onTranscript: line => this.#emitTranscript(line),
    });
    this.#cleanups.push(() => room.unregisterTextStreamHandler(TRANSCRIPTION_TOPIC));
  }

  #listenToAudio(room: Room): void {
    this.#addRoomListener(room, RoomEvent.TrackSubscribed, track => {
      if (this.#isLive()) this.#audio.attach(track);
      this.#syncPlayback(room);
    });
    this.#addRoomListener(room, RoomEvent.TrackUnsubscribed, track => {
      this.#audio.detach(track);
      this.#syncPlayback(room);
    });
    this.#addRoomListener(room, RoomEvent.AudioPlaybackStatusChanged, () => {
      this.#syncPlayback(room);
    });
  }

  #listenToConnection(room: Room): void {
    this.#addRoomListener(room, RoomEvent.Reconnecting, () => {
      this.#isReconnecting = true;
      this.#cancelAgentCheck();
      this.#monitor?.reconnecting();
    });
    this.#addRoomListener(room, RoomEvent.SignalReconnecting, () => {
      this.#isReconnecting = true;
      this.#monitor?.signalReconnecting();
    });
    this.#addRoomListener(room, RoomEvent.Reconnected, () => {
      this.#isReconnecting = false;
      this.#monitor?.reconnected();
      this.#resyncMicrophone(room);
      this.#checkAgentAfterReconnect(room).catch(() => undefined);
      if (this.#isTextChat && this.#phase === 'active') this.#catchUp();
    });
    this.#addRoomListener(room, RoomEvent.Disconnected, reason => {
      this.#cancelAgentCheck();
      this.#onDisconnected(reason);
    });
    this.#addRoomListener(room, RoomEvent.ConnectionQualityChanged, (quality, participant) => {
      const network = toNetwork(quality);

      if (!network || participant !== room.localParticipant) return;
      this.#onQuality(network);
    });
    this.#cleanups.push(() => clearTimeout(this.#qualityTimer));
  }

  // Asks for every line again: the agent wrote some before this browser joined, and can't tell what
  // a dropped connection lost.
  #catchUp(): void {
    this.#agentCalls
      ?.resume()
      .then(() => {
        // A chat has no audio to show that data flows again; this answer does.
        if (!this.#isReconnecting) this.#monitor?.reconnected();
      })
      .catch((error: unknown) => {
        if (this.#releaseAbort.signal.aborted) return;
        this.#emitError(new WayloVoiceError('TRANSCRIPT_FAILED', error));
      });
  }

  #onQuality(network: WayloVoiceNetwork): void {
    this.#pendingQuality = network;

    if (network === 'good' || this.#quality !== 'good') {
      clearTimeout(this.#qualityTimer);
      this.#qualityTimer = undefined;
      this.#quality = network;
      this.#syncNetwork();

      return;
    }

    this.#qualityTimer ??= setTimeout(() => {
      this.#qualityTimer = undefined;
      this.#quality = this.#pendingQuality;
      this.#syncNetwork();
    }, POOR_QUALITY_AFTER_MS);
  }

  #watchConnection(room: Room): void {
    const monitor = new ConnectionMonitor({
      onChange: health => {
        this.#health = health;
        this.#syncNetwork();
      },
      onGiveUp: () => {
        if (this.#phase !== 'active') return;
        this.#fail(new WayloVoiceError('CONNECTION_LOST', new Error(RECONNECTING_TOO_LONG))).catch(
          () => undefined,
        );
      },
      readStats: () => connectionStats(room),
    });

    this.#monitor = monitor;
    monitor.start();

    if (this.#isTextChat) {
      const onOnline = () => this.#catchUp();

      globalThis.addEventListener('online', onOnline);
      this.#cleanups.push(() => globalThis.removeEventListener('online', onOnline));
    }

    this.#cleanups.push(() => {
      monitor.stop();
      this.#monitor = undefined;
    });
  }

  #syncNetwork(): void {
    const { isReconnecting, isUnstable } = this.#health;
    const network = worseNetwork(this.#quality, isUnstable || isReconnecting ? 'poor' : 'good');

    if (this.#phase !== 'active') {
      this.#updateState({ network });

      return;
    }

    this.#updateState({ connection: isReconnecting ? 'reconnecting' : 'connected', network });
  }

  #listenToAgent(room: Room): void {
    this.#addRoomListener(room, RoomEvent.ParticipantConnected, participant => {
      if (participant.isAgent && this.#phase === 'active') this.#agent = participant;
      this.#syncAgent(room);
    });
    this.#addRoomListener(
      room,
      RoomEvent.ParticipantAttributesChanged,
      (_changed, participant: Participant) => {
        if (!participant.isAgent) return;
        // Latched now: the attributes may be gone by the time the agent leaves.
        this.#outcome = readSessionOutcome(participant.attributes) ?? this.#outcome;
        this.#syncAgent(room);
      },
    );
    this.#addRoomListener(room, RoomEvent.ParticipantDisconnected, (participant, reason) => {
      this.#syncAgent(room);
      if (participant.identity !== this.#agent?.identity) return;
      // A full reconnect also reports every participant as disconnected, then switches the room
      // to reconnecting in the same tick. Looking one microtask later tells the two apart.
      queueMicrotask(() =>
        this.#onAgentLeft(
          room,
          participant,
          new WayloVoiceError('AGENT_LEFT', disconnectCause(AGENT_LEFT, reason)),
        ),
      );
    });
  }

  #queueDeviceFollow(room: Room): void {
    this.#queueChange(() => this.#followDevices(room)).catch((error: unknown) =>
      this.#emitError(toWayloVoiceError(error, [])),
    );
  }

  #listenToDevices(room: Room): void {
    this.#addRoomListener(room, RoomEvent.MediaDevicesChanged, () => this.#queueDeviceFollow(room));
    // Read the room's choice: on an OS default change LiveKit reports the new device but keeps 'default'.
    this.#addRoomListener(room, RoomEvent.ActiveDeviceChanged, kind => {
      const deviceId = room.getActiveDevice(kind);

      if (deviceId === undefined) return;
      if (kind === 'audioinput') this.#updateState({ microphoneDeviceId: deviceId });
      if (kind === 'audiooutput') this.#updateState({ speakerDeviceId: deviceId });
    });

    const isMicrophone = (publication: TrackPublication, participant: Participant) =>
      participant === room.localParticipant && publication.source === Track.Source.Microphone;

    const sync = (publication: TrackPublication, participant: Participant) => {
      if (isMicrophone(publication, participant)) this.#syncMicrophone(room);
    };

    this.#addRoomListener(room, RoomEvent.LocalTrackPublished, (publication, participant) => {
      if (isMicrophone(publication, participant)) this.#resyncMicrophone(room);
    });
    this.#addRoomListener(room, RoomEvent.LocalTrackUnpublished, sync);
    this.#addRoomListener(room, RoomEvent.TrackMuted, sync);
    this.#addRoomListener(room, RoomEvent.TrackUnmuted, sync);
  }

  #addRoomListener<E extends keyof RoomEventCallbacks>(
    room: Room,
    event: E,
    handler: RoomEventCallbacks[E],
  ): void {
    room.on(event, handler);
    this.#cleanups.push(() => room.off(event, handler));
  }

  // A full rejoin after LiveKit closed the room lands in a new, empty room; the agent is gone for good.
  async #checkAgentAfterReconnect(room: Room): Promise<void> {
    this.#cancelAgentCheck();
    if (this.#phase !== 'active') return;
    this.#syncAgent(room);
    if (findAgent(room)) return;

    const check = new AbortController();

    this.#agentCheck = check;

    try {
      this.#agent = await waitForAgent(room, RECONNECT_AGENT_TIMEOUT_MS, check.signal);
      this.#syncAgent(room);
    } catch {
      if (check.signal.aborted || findAgent(room)) return;
      this.#onAgentLeft(
        room,
        this.#agent,
        // The visitor is back online by now, so a chat doesn't blame their connection.
        new WayloVoiceError(
          this.#isTextChat ? 'AGENT_LEFT' : 'CONNECTION_LOST',
          new Error(NO_AGENT_AFTER_RECONNECT),
        ),
      );
    } finally {
      if (this.#agentCheck === check) this.#agentCheck = undefined;
    }
  }

  #cancelAgentCheck(): void {
    this.#agentCheck?.abort();
    this.#agentCheck = undefined;
  }

  #onAgentLeft(room: Room, agent: RemoteParticipant | undefined, fallback: WayloVoiceError): void {
    if (this.#phase !== 'active' || room.state !== ConnectionState.Connected) return;
    this.#cancelAgentCheck();
    const outcome = this.#outcome ?? readSessionOutcome(agent?.attributes);

    if (decideAgentLeft(outcome) === 'end') {
      this.#end(outcome?.endReason);
    } else {
      this.#failFromOutcome(outcome, fallback);
    }
  }

  #onDisconnected(reason: DisconnectReason | undefined): void {
    const outcome = this.#outcome ?? readSessionOutcome(this.#agent?.attributes);
    const decision = decideDisconnect({
      isConnected: this.#isConnected,
      isReconnecting: this.#isReconnecting,
      isTextChat: this.#isTextChat,
      outcome,
      phase: this.#phase,
      reason,
    });

    switch (decision) {
      case 'abort_start':
        this.#startAbort?.abort(this.#isTextChat ? chatClosed(reason) : connectionFailed(reason));
        break;
      case 'end':
        this.#end(outcome?.endReason ?? (this.#isTextChat ? chatEndReason(reason) : undefined));
        break;
      case 'fail':
        this.#failFromOutcome(
          outcome,
          this.#isTextChat ? agentGone(reason) : connectionFailed(reason),
        );
        break;
      case 'ignore':
        break;
      case 'lose':
        this.#failFromOutcome(outcome, connectionLost(reason));
        break;
    }
  }

  #end(reason: SessionEndReason | undefined): void {
    this.#ending = true;
    this.#setPhase('ended');
    this.#releaseRoom()
      .then(() => this.#close(completedEnd(reason, this.#endedMessage(reason))))
      .catch(() => undefined);
  }

  async #fail(error: WayloVoiceError, reason?: SessionEndReason): Promise<void> {
    const wasActive = this.#phase === 'active';
    const message = this.#failureMessage(error, wasActive);

    this.#error = error;
    // A failure with no promise left to reject is reported as an `error` event.
    if (wasActive) this.#emitError(error);
    this.#ending = true;
    if (this.#isLive()) this.#setPhase('failed');
    await this.#releaseRoom();
    this.#close(failedEnd(error, reason, message));
  }

  #endedMessage(reason: SessionEndReason | undefined): string | undefined {
    return this.#isTextChat && !isOrdinaryEnd(reason) ? this.#visitorMessages.ended : undefined;
  }

  // Unset when the visitor's own connection or login is the problem: the host words those.
  #failureMessage({ code }: WayloVoiceError, wasActive: boolean): string | undefined {
    if (!this.#isTextChat) return undefined;
    if (this.#refusalMessage !== undefined) return this.#refusalMessage;
    if (isVisitorsOwn(code)) return undefined;
    if (wasActive) return this.#visitorMessages.ended;

    return globalThis.navigator?.onLine === false ? undefined : this.#visitorMessages.unavailable;
  }

  #failFromOutcome(outcome: SessionOutcome | null, fallback: WayloVoiceError): Promise<void> {
    if (outcome?.state === 'error') {
      return this.#fail(new WayloVoiceError('AGENT_ERROR'), outcome.endReason);
    }

    return this.#fail(fallback);
  }

  #releaseRoom(): Promise<void> {
    this.#releasePromise ??= this.#disconnectRoom();

    return this.#releasePromise;
  }

  async #disconnectRoom(): Promise<void> {
    const room = this.#room;

    this.#cancelAgentCheck();
    this.#releaseAbort.abort();
    if (!room) return;
    this.#audio.clear();
    this.#microphoneLevel.clear();

    for (const cleanup of this.#cleanups.splice(0)) cleanup();

    microphoneTrack(room)?.stop();
    await room.disconnect().catch(() => undefined);
  }

  #syncAgent(room: Room): void {
    const agent = findAgent(room);

    this.#updateState({ agent: agent ? toAgentState(agent.attributes) : 'none' });
  }

  // Reads the published track, so the state never claims a mute LiveKit lacks.
  #syncMicrophone(room: Room): void {
    const track = microphoneTrack(room);

    if (track?.mediaStreamTrack.readyState === 'live') {
      this.#updateState({ microphone: track.isMuted ? 'muted' : 'on' });

      return;
    }

    // A muted mic that ended stays muted: LiveKit opens the system default on the next unmute.
    const isMutedByVisitor = track?.isMuted === true && this.#muted && !this.#isMicrophoneMissing;

    this.#updateState({ microphone: isMutedByVisitor ? 'muted' : 'off' });
  }

  // A full reconnect unpublishes, restarts and republishes the mic; a mute pressed meanwhile waits.
  #resyncMicrophone(room: Room): void {
    const track = microphoneTrack(room);

    this.#syncMicrophone(room);
    if (this.#phase !== 'active' || !track || track.isMuted === this.#muted) return;
    this.#requestMuted(room, this.#muted).catch((error: unknown) =>
      this.#emitError(toWayloVoiceError(error, [])),
    );
  }

  #syncPlayback(room: Room): void {
    if (!this.#audio.hasTracks()) {
      this.#updateState({ playback: 'stopped' });
    } else {
      this.#updateState({ playback: room.canPlaybackAudio ? 'playing' : 'blocked' });
    }
  }

  #updateState(changes: Partial<WayloVoiceState>): void {
    if (this.#ending) return;
    let next = mergeState(this.#state, changes);

    if (!next) return;
    this.#hasAgentSpoken ||= next.agent === 'speaking';
    // Nothing is spoken in a chat, so there is no first line to wait for.
    const stage = toStage(next, this.#state.stage, this.#hasAgentSpoken || this.#isTextChat);

    if (stage !== next.stage) next = Object.freeze({ ...next, stage });

    const { timings } = next;

    if (timings) {
      const marked = agentStepsReached(next).reduce(
        (reached, step) => this.#timer.mark(reached, step),
        timings,
      );

      if (marked !== timings) next = Object.freeze({ ...next, timings: marked });
    }

    this.#state = next;
    this.#events.emit('state', next);
  }

  #markTiming(step: TimingStep): void {
    const { timings } = this.#state;

    if (timings) this.#updateState({ timings: this.#timer.mark(timings, step) });
  }

  #close(end: WayloVoiceEnd): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#state = Object.freeze({
      ...this.#state,
      agent: 'none',
      connection: 'disconnected',
      end,
      microphone: 'off',
      network: 'good',
      playback: 'stopped',
      stage: 'ended',
    });
    this.#events.emit('state', this.#state);
  }

  #emitError(error: WayloVoiceError): void {
    if (!this.#ending) this.#events.emit('error', error);
  }

  #emitTranscript(line: WayloVoiceTranscript): void {
    if (!this.#ending) this.#events.emit('transcript', line);
  }

  #isLive(): boolean {
    return this.#phase === 'starting' || this.#phase === 'active';
  }

  #setPhase(phase: CallPhase): void {
    if (this.#phase === phase) return;
    this.#phase = phase;
    this.#phaseEvents.emit('phase', phase);

    if (phase === 'starting') {
      this.#updateState({ connection: 'connecting', timings: this.#timer.start() });
    }

    if (phase === 'active') {
      this.#updateState({ connection: 'connected' });
      if (this.#room) this.#watchConnection(this.#room);
    }
  }
}

async function abortableStep<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  toError: (error: unknown) => WayloVoiceError,
): Promise<T> {
  try {
    return await abortable(promise, signal);
  } catch (error) {
    throw signal.aborted ? signal.reason : toError(error);
  }
}

function agentGone(reason: DisconnectReason | undefined): WayloVoiceError {
  return new WayloVoiceError('AGENT_LEFT', disconnectCause(ROOM_DISCONNECTED, reason));
}

// The room went away while the chat was starting: the visitor's connection, or our side.
function chatClosed(reason: DisconnectReason | undefined): WayloVoiceError {
  return reason !== undefined && LOST_DISCONNECT_REASONS.has(reason)
    ? connectionLost(reason)
    : chatUnavailable(reason);
}

function chatUnavailable(reason: DisconnectReason | undefined): WayloVoiceError {
  return new WayloVoiceError('CHAT_UNAVAILABLE', disconnectCause(ROOM_DISCONNECTED, reason));
}

function completedEnd(reason?: SessionEndReason, visitorMessage?: string): WayloVoiceEnd {
  return {
    status: 'completed',
    ...(reason && { reason }),
    ...(visitorMessage && { visitorMessage }),
  };
}

function connectionFailed(reason: DisconnectReason | undefined): WayloVoiceError {
  return new WayloVoiceError('CONNECTION_FAILED', disconnectCause(ROOM_DISCONNECTED, reason));
}

function connectionLost(reason: DisconnectReason | undefined): WayloVoiceError {
  return new WayloVoiceError('CONNECTION_LOST', disconnectCause(ROOM_DISCONNECTED, reason));
}

async function connectionStats(room: Room): Promise<ConnectionStats[]> {
  const sources: [string, Track | undefined][] = [['publisher', microphoneTrack(room)]];

  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      sources.push(['subscriber', publication.track]);
    }
  }

  const stats = await Promise.all(
    sources.map(async ([source, track]) => {
      const report = await track?.getRTCStatsReport().catch(() => undefined);

      return report ? readConnectionStats(report, source) : null;
    }),
  );

  return stats.filter(stat => stat !== null);
}

function failedEnd(
  error: WayloVoiceError,
  reason?: SessionEndReason,
  visitorMessage?: string,
): WayloVoiceEnd {
  return {
    error,
    status: 'failed',
    ...(reason && { reason }),
    ...(visitorMessage && { visitorMessage }),
  };
}

function isMessageFailed(error: unknown): error is WayloVoiceError {
  return error instanceof WayloVoiceError && error.code === 'MESSAGE_FAILED';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function microphoneTrack(room: Room): LocalTrack | undefined {
  return room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
}

async function openMicrophone(room: Room, deviceId: string | undefined): Promise<LocalTrack> {
  const { localParticipant } = room;

  try {
    const [track] = await localParticipant
      .createTracks({ audio: deviceId === undefined ? true : { deviceId: { exact: deviceId } } })
      .catch((error: unknown) => {
        if (deviceId === undefined || !isMissingDevice(error)) throw error;

        return localParticipant.createTracks({ audio: true });
      });

    if (!track) throw new DeviceUnsupportedError('No microphone track was created.');

    return track;
  } catch (error) {
    throw toMicrophoneError(error, []);
  }
}

async function reopenMicrophone(room: Room, deviceId: string): Promise<void> {
  await room
    .switchActiveDevice('audioinput', deviceId)
    .catch(() => room.switchActiveDevice('audioinput', DEFAULT_DEVICE_ID, false))
    .catch(() => undefined);
}

function requireAgentTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_AGENT_TIMEOUT_MS;

  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError('agentTimeoutMs must be a finite number of milliseconds above 0.');
  }

  return value;
}

function requireHeaders(value: SessionHeaders | undefined): SessionHeaders | undefined {
  if (value !== undefined && typeof value !== 'function') {
    throw new RangeError('headers must be a function that returns the request headers.');
  }

  return value;
}

function requireSessionEndpoint(value: string | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RangeError('sessionEndpoint must be a non-empty URL string.');
  }

  let url: URL;

  try {
    url = new URL(value, globalThis.location.href);
  } catch {
    throw new RangeError('sessionEndpoint must be a valid URL.');
  }

  if (url.origin !== globalThis.location.origin) {
    throw new RangeError('sessionEndpoint must be on the same origin as the page.');
  }

  return value;
}

function requireStartOptions(value: WayloVoiceStartOptions | undefined): SessionRequest {
  if (!isPlainObject(value)) throw new RangeError('start() options must be an object.');

  if (typeof value.agentId !== 'string' || value.agentId.trim() === '') {
    throw new RangeError('agentId must be a non-empty string.');
  }

  if (value.metadata !== undefined && !isPlainObject(value.metadata)) {
    throw new RangeError('metadata must be a plain object.');
  }

  if (value.modality !== undefined && !SESSION_MODALITIES.includes(value.modality)) {
    throw new RangeError("modality must be 'voice' or 'text'.");
  }

  return value;
}

function secretsFrom(session: WebSessionBootstrap): string[] {
  const secrets = [session.livekitUrl, session.participantToken];

  return session.turn ? [...secrets, session.turn.credential] : secrets;
}

// Test-only; not re-exported from index.ts.
export function inspectCall(call: WayloVoice): CallInspection {
  return inspectInternals(call);
}
