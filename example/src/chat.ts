import {
  WayloVoice,
  WayloVoiceError,
  type WayloVoiceStage,
  type WayloVoiceState,
  type WayloVoiceTranscript,
} from '@waylovoice/client';
import { DeepChat } from 'deep-chat';

const STATUS: Record<WayloVoiceStage, string> = {
  connecting: 'Connecting…',
  ended: 'Chat ended',
  idle: '',
  joining: 'The agent is joining…',
  listening: 'Your turn',
  preparing: 'The agent is joining…',
  reconnecting: 'Reconnecting…',
  speaking: 'The agent is writing…',
  thinking: 'The agent is thinking…',
};

// For a failure before the SDK starts. After that the SDK gives the text.
const UNAVAILABLE =
  "Chat isn't available right now. Please contact us directly and our team will help you.";

interface MessageBody {
  messages: { text?: string }[];
}

const toggle = document.querySelector<HTMLButtonElement>('#toggle')!;
const statusText = document.querySelector<HTMLElement>('#status')!;
const problem = document.querySelector<HTMLElement>('#problem')!;
const box = document.querySelector<HTMLElement>('#chat')!;
let wayloVoice: WayloVoice | undefined;
let isStarting = false;

function createDeepChat(onMessage: (text: string) => void): DeepChat {
  const chat = new DeepChat();

  chat.style.display = 'block';
  chat.style.width = '100%';
  chat.style.height = '28rem';
  chat.style.borderRadius = '0.5rem';
  // Deep Chat's websocket mode: a reply can come at any time, not only right after a message.
  chat.connect = {
    handler: (_body, signals) => {
      const listener = ({ messages }: MessageBody) => onMessage(messages[0]?.text ?? '');

      Object.assign(signals.newUserMessage, { listener });
      signals.onOpen();
    },
    websocket: true,
  };

  return chat;
}

function isLive(state: WayloVoiceState | undefined): boolean {
  return state !== undefined && state.connection !== 'idle' && !state.end;
}

function render(state: WayloVoiceState): void {
  toggle.textContent = isLive(state) ? 'End chat' : 'Start chat';
  statusText.textContent = STATUS[state.stage];
  if (state.end) problem.textContent = visitorProblem(state.end);
}

/** Makes Deep Chat show these lines: it has one method to add a message and one to change it. */
function show(chat: DeepChat, lines: readonly WayloVoiceTranscript[]): void {
  const wanted = lines.map(({ failed, speaker, text }) => ({
    role: speaker === 'agent' ? 'ai' : 'user',
    text: failed ? `${text}\n\n_Not delivered_` : text,
  }));

  // Deep Chat can't move a message. A line that belongs before another needs a fresh list.
  if (chat.getMessages().some(({ role }, index) => role !== wanted[index]?.role)) {
    chat.clearMessages();
  }

  const shown = chat.getMessages();

  for (const [index, message] of wanted.entries()) {
    if (index >= shown.length) chat.addMessage(message);
    else if (shown[index]?.text !== message.text) chat.updateMessage(message, index);
  }
}

// The SDK sends a line again as it grows, so keep the latest of each id.
function sortedLines(lines: ReadonlyMap<string, WayloVoiceTranscript>) {
  return [...lines.values()].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity));
}

async function startChat(): Promise<void> {
  problem.textContent = '';
  // Before the chat box shows: from start() on, a message waits for the agent.
  const response = await fetch('/api/example/agent');
  const { agentId } = await response.json();
  const lines = new Map<string, WayloVoiceTranscript>();
  const call = new WayloVoice({ sessionEndpoint: '/api/waylo/session' });
  const chat = createDeepChat(text => {
    call.sendMessage(text).catch(() => {
      if (isLive(call.getState())) problem.textContent = "Your message wasn't sent. Try again.";
    });
  });

  wayloVoice = call;
  box.replaceChildren(chat);
  call.on('state', state => {
    render(state);
    if (state.end) chat.disableSubmitButton();
  });
  call.on('transcript', line => {
    lines.set(line.id, line);
    show(chat, sortedLines(lines));
  });

  await call.start({ agentId, modality: 'text' });
}

// What to say when it's the visitor's side that failed. Everything else has `end.visitorMessage`.
function visitorProblem(end: NonNullable<WayloVoiceState['end']>): string {
  if (end.visitorMessage) return end.visitorMessage;
  if (end.status === 'completed' || end.error.code === 'CANCELLED') return '';
  if (end.error.code === 'AUTH_REQUIRED') return 'Please sign in to chat.';
  if (end.error.code === 'ACCESS_DENIED') return "You can't use this chat.";

  return 'Your connection dropped. Check your internet and start a new chat.';
}

toggle.addEventListener('click', () => {
  if (isLive(wayloVoice?.getState())) {
    wayloVoice?.stop();

    return;
  }

  // A second click while the agent is looked up would start a second chat.
  if (isStarting) return;
  isStarting = true;

  startChat()
    .catch((error: unknown) => {
      console.warn(error);
      // A failed start() ends in `state.end`, which render() words. The lookup before it doesn't.
      if (!(error instanceof WayloVoiceError)) problem.textContent = UNAVAILABLE;
    })
    .finally(() => {
      isStarting = false;
    });
});
