# Changelog

All notable changes to `@waylovoice/client` are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Text chat: `start({ agentId, modality: 'text' })` talks to the same agent in writing, with no microphone prompt and no sound. Your session endpoint must forward `modality`.
- `sendMessage(text)` sends a typed message, in a text chat or during a voice call. It rejects with the new `MESSAGE_FAILED` code when the message can't be delivered.
- `transcript` lines can carry `order`, the line's place in a text chat, and `failed`, for a typed message that didn't reach the agent.
- `state.end.visitorMessage`: what to show the visitor when a text chat can't start or has to stop, in the words set on the agent. Unset after an ordinary end, when the visitor's own connection dropped, and in voice calls. Your session endpoint can send it as `{ visitorMessage }` when it refuses a chat.
- `CHAT_UNAVAILABLE`: a text chat could not start. The error says nothing about the cause.
- `end.reason` covers every Waylo API end reason. `brain_error` (the agent's own bot failed), `client_end` and `disclosure_failed` used to be dropped, leaving `reason` unset.

### Changed

- `homepage` points at https://docs.staging.app.waylovoice.ai.

## [0.1.1] - 2026-11-02

First public release.

### Added

- `new WayloVoice({ sessionEndpoint })` starts a call with `start({ agentId })` and ends it with `stop()`; the session comes from your own backend.
- Live call state (`stage`, `connection`, `agent`, `microphone`, `network`, `playback`), transcripts and error codes.
- Reconnects after short network drops, and ends the call with `CONNECTION_LOST` when it can't continue.
- Mute, agent volume, audio resume, microphone level, and microphone and speaker choice.
- Start timings for each step of the call.
- `llms.txt`, a one-file summary of the SDK for AI coding assistants.

[Unreleased]: https://github.com/conversational-wayloai/client-sdk-web/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/conversational-wayloai/client-sdk-web/releases/tag/v0.1.1
