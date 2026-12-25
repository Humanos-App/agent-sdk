import { describe, expect, it } from 'vitest';
import { AGENT_OUTCOME_EVENTS, asEventType } from '../src/events.js';

describe('outcome events — the second phase of two-phase execution (v0.3 §2.1)', () => {
  it('maps the two kinds onto the two EventTypes and nothing else', () => {
    expect(asEventType('completed')).toBe('CALL_COMPLETED');
    expect(asEventType('failed')).toBe('CALL_FAILED');
    expect([...AGENT_OUTCOME_EVENTS]).toEqual(['CALL_COMPLETED', 'CALL_FAILED']);
  });
});
