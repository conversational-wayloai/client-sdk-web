import { abortable } from './abortable.js';
import { WayloVoiceError, type WayloVoiceErrorCode } from './errors.js';
import { requireSession, type SessionModality, type WebSessionBootstrap } from './session.js';
import { readVisitorMessage } from './visitor-message.js';

/** Gets the `visitorMessage` a refused chat's endpoint answered with, if any. */
export type OnVisitorMessage = (message: string | undefined) => void;

/** Returns extra headers for the session endpoint request, such as `Authorization`. */
export type SessionHeaders = () => Record<string, string> | Promise<Record<string, string>>;

export interface SessionRequest {
  agentId: string;
  metadata?: Record<string, unknown>;
  /** `text` starts a chat: no microphone and no audio. Default `voice`. */
  modality?: SessionModality;
}

const SESSION_REQUEST_TIMEOUT_MS = 15_000;

const STATUS_ERROR_CODES: ReadonlyMap<number, WayloVoiceErrorCode> = new Map([
  [401, 'AUTH_REQUIRED'],
  [403, 'ACCESS_DENIED'],
  [429, 'LIMIT_REACHED'],
]);

async function postSession(
  endpoint: string,
  { agentId, metadata, modality }: SessionRequest,
  headers: Record<string, string>,
  signal: AbortSignal,
  onVisitorMessage: OnVisitorMessage,
): Promise<WebSessionBootstrap> {
  const secrets = Object.values(headers);
  let response: Response;

  try {
    response = await fetch(endpoint, {
      body: JSON.stringify({ agentId, metadata, modality }),
      credentials: 'same-origin',
      headers: { ...headers, 'Content-Type': 'application/json' },
      method: 'POST',
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    throw new WayloVoiceError('CONNECTION_FAILED', error, secrets);
  }

  if (response.type === 'opaqueredirect') {
    throw new WayloVoiceError(
      'AUTH_REQUIRED',
      new Error('Session endpoint redirected; answer 401 instead of redirecting to a login page.'),
    );
  }

  if (!response.ok && modality === 'text') {
    onVisitorMessage(await visitorMessageOf(response));
    throw toChatStatusError(response.status);
  }

  if (!response.ok) throw toStatusError(response.status);

  // The parse error can quote the body, which may hold the token; it is left out of the cause.
  const body: unknown = await response.json().catch(() => {
    throw new WayloVoiceError('INVALID_SESSION');
  });

  const session = requireSession(body);

  // A backend that drops `modality` creates a voice session, whose agent would wait to be spoken to.
  if ((session.modality ?? 'voice') !== (modality ?? 'voice')) {
    throw new WayloVoiceError(
      'INVALID_SESSION',
      new Error('The session has another modality; pass `modality` on to the Waylo API.'),
    );
  }

  return session;
}

// headers() errors can quote a token; keep only a fixed message.
async function resolveHeaders(
  getHeaders: SessionHeaders | undefined,
): Promise<Record<string, string>> {
  try {
    return (await getHeaders?.()) ?? {};
  } catch {
    throw new WayloVoiceError('CONNECTION_FAILED', new Error('The headers() function failed.'));
  }
}

function timeoutError(): WayloVoiceError {
  return new WayloVoiceError(
    'CONNECTION_FAILED',
    new Error(`Session endpoint did not answer within ${SESSION_REQUEST_TIMEOUT_MS / 1000} s.`),
  );
}

// The status stays out of the cause: it could tell a visitor why the chat was refused.
function toChatStatusError(status: number): WayloVoiceError {
  return new WayloVoiceError(STATUS_ERROR_CODES.get(status) ?? 'CHAT_UNAVAILABLE');
}

function toStatusError(status: number): WayloVoiceError {
  const cause = Object.assign(new Error(`Session endpoint answered HTTP ${status}.`), { status });

  return new WayloVoiceError(STATUS_ERROR_CODES.get(status) ?? 'CONNECTION_FAILED', cause);
}

// Only this one field is read; the rest of a refusal never reaches the page.
async function visitorMessageOf(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => undefined);

  return typeof body === 'object' && body !== null
    ? readVisitorMessage((body as { visitorMessage?: unknown }).visitorMessage)
    : undefined;
}

// One request, no retry and no Idempotency-Key: retrying POST /sessions/web is the backend's job.
export async function fetchSession(
  endpoint: string,
  request: SessionRequest,
  getHeaders: SessionHeaders | undefined,
  signal: AbortSignal,
  onVisitorMessage: OnVisitorMessage = () => {},
): Promise<WebSessionBootstrap> {
  const headers = await resolveHeaders(getHeaders);

  signal.throwIfAborted();
  const deadline = new AbortController();
  const onAbort = () => deadline.abort(signal.reason);
  const timer = setTimeout(() => deadline.abort(timeoutError()), SESSION_REQUEST_TIMEOUT_MS);

  signal.addEventListener('abort', onAbort, { once: true });

  try {
    return await abortable(
      postSession(endpoint, request, headers, deadline.signal, onVisitorMessage),
      deadline.signal,
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
