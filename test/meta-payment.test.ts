import { describe, expect, it } from 'vitest';
import { MetaError, metaErrorText } from '../server/meta/client.js';

describe('Meta payment problems', () => {
  it('say where to add money, and hold the number until it is checked again', () => {
    const text = metaErrorText(131042, 'Business eligibility payment issue');
    expect(text).toMatch(/Billing & payments → Messaging accounts/);
    expect(text).toMatch(/Check connection/);
    // An account-level problem: sending stops on that number instead of failing message after message.
    expect(new MetaError(400, text, 131042).kind).toBe('auth');
  });
});
