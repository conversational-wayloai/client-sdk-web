import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createMessageId,
  MESSAGE_MAX_LENGTH,
  REFUSED_CODES,
  requireMessage,
} from '../src/messages.js';
import { SESSION_MODALITIES } from '../src/session.js';

const UUID_V4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('values copied from the Waylo API', () => {
  it('pins the limit, the refusals and the modalities', () => {
    expect(MESSAGE_MAX_LENGTH).toBe(4000);
    expect(REFUSED_CODES).toEqual({ ended: 4010, malformed: 4000, notCaller: 4003 });
    expect(SESSION_MODALITIES).toEqual(['voice', 'text']);
  });
});

describe('createMessageId', () => {
  it('mints a lowercase UUID v4', () => {
    expect(createMessageId()).toMatch(UUID_V4);
    expect(createMessageId()).not.toBe(createMessageId());
  });

  it('mints one on a plain http page, where randomUUID() is missing', () => {
    const { crypto } = globalThis;

    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes),
    });

    expect(createMessageId()).toMatch(UUID_V4);
    expect(createMessageId()).not.toBe(createMessageId());
  });
});

describe('requireMessage', () => {
  it('trims the text and keeps its line breaks', () => {
    expect(requireMessage('  one\ntwo  ')).toBe('one\ntwo');
    expect(requireMessage('x'.repeat(MESSAGE_MAX_LENGTH))).toHaveLength(MESSAGE_MAX_LENGTH);
  });

  it('counts an emoji as one character, as the agent does', () => {
    const text = '🥩'.repeat(MESSAGE_MAX_LENGTH);

    expect(requireMessage(text)).toBe(text);
    expect(() => requireMessage(`${text}🥩`)).toThrow(RangeError);
  });

  it.each([undefined, 7, '', ' \n ', 'x'.repeat(MESSAGE_MAX_LENGTH + 1)])(
    'throws RangeError for %j',
    value => {
      expect(() => requireMessage(value)).toThrow(RangeError);
    },
  );
});
