/**
 * v0.4 §15.3, §15.8.1 — an outcome reported under a v0.4 policy: its proof is over
 * `JCS({ mandate | policy, tool: "report_outcome", params, noTool: true })`, and a failure is reported as a code,
 * the tool's own text never sent.
 */
import { describe, expect, it, vi } from 'vitest';
import { claudeHooks, type PendingCalls } from '../src/adapters/claude-hooks.js';
import { ViaGuard, failureReason, softwareKey } from '../src/index.js';
import { buildDelegatedPoP, type ViaAgentKey } from '../src/key-provider.js';
import {
  CALL_FAILED_REASONS,
  callDigest,
  canonicalizeRFC8785,
  computeSRI,
  buildRule,
  decodePoP,
  jwkThumbprint,
  limitsOutcomeCallDigest,
  limitsOutcomeParams,
  toolDefinitionDigest,
  type ViaMandateCredential,
} from '../src/sdk.js';
import { TEST_GRANTOR, createLimitsTestVerifier, type LimitsPolicy, type ToolDefinition } from '../src/testing.js';
import type { ChallengeGrant, GuardTool, GuardVerifier, ReportOutcomeInput } from '../src/types.js';
import { agentScene } from './harness/agent.js';

const AGENT = 'did:web:humanos.tech:agent:support';
const POLICY = 'urn:via:policy:acme';
const REFUND: ToolDefinition = { name: 'create_refund', description: 'Refund a charge.', inputSchema: { type: 'object', properties: { amount: { type: 'number' } } } };
const LIST: ToolDefinition = { name: 'list_refunds', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
const DEFS: Record<string, ToolDefinition> = { 'stripe/create_refund': REFUND, 'stripe/list_refunds': LIST };
const TOOLS: Record<string, GuardTool> = {
  create_refund: { key: 'stripe/create_refund', definition: REFUND },
  list_refunds: { key: 'stripe/list_refunds', definition: LIST },
};
const policy = (): LimitsPolicy => ({
  $id: POLICY,
  type: 'VIAPolicy',
  version: 2,
  default: 'deny',
  tools: {
    'stripe/create_refund': { effect: 'mandate', digest: toolDefinitionDigest(REFUND), approvers: [TEST_GRANTOR] },
    'stripe/list_refunds': { effect: 'allow', digest: toolDefinitionDigest(LIST) },
  },
});
/** What a person in the organization might read in a tool's error: it must never leave the agent. */
const SECRET = 'card 4242 of ana@example.test was declined';

async function setup() {
  const key = await softwareKey();
  const t = createLimitsTestVerifier({ policy: policy(), definitions: DEFS, agentKey: key, agentDid: AGENT });
  const reports: ReportOutcomeInput[] = [];
  const answers: unknown[] = [];
  const verifier: GuardVerifier = {
    challenge: (input) => t.verifier.challenge(input),
    verify: (input) => t.verifier.verify(input),
    reportOutcome: async (input) => {
      reports.push(input);
      const answer = await t.verifier.reportOutcome(input);
      answers.push(answer);
      return answer;
    },
  };
  let held: ViaMandateCredential | undefined;
  const guard = new ViaGuard({ agentKey: key, agentDid: AGENT, verifier, tools: (tool) => TOOLS[tool], mandates: { mandateFor: () => (held ? { mandate: held } : undefined) } });
  const grant = () =>
    (held = t.grant({
      description: { text: 'Refund order 1182, up to 120 EUR', lang: 'en', author: 'agent' },
      maxCalls: 5,
      tools: { 'stripe/create_refund': { digest: toolDefinitionDigest(REFUND), rules: [buildRule([{ left: 'amount', op: '<=', value: 12000 }], REFUND.inputSchema)] } },
    }));
  return { t, key, guard, reports, answers, grant };
}

/** A proof over `call_digest`, on a fresh challenge of the test verifier. */
async function popOver(t: { verifier: GuardVerifier }, key: ViaAgentKey, hashOf: (ch: ChallengeGrant) => string, mandate?: string): Promise<{ pop: string; ch: ChallengeGrant }> {
  const ch = (await t.verifier.challenge({ agentDid: AGENT, ...(mandate ? { mandate } : {}) })) as ChallengeGrant;
  const pop = await buildDelegatedPoP(
    { cnf: { jkt: jwkThumbprint(key.publicJwk) }, aud: ch.aud, nonce: ch.nonce, iat: Math.floor(Date.now() / 1000), call_digest: hashOf(ch) },
    key.sign,
  );
  return { pop, ch };
}

/** The report's input without `noTool`: what a call of a tool of that name would sign. */
const bareDigest = (params: Record<string, unknown>) => computeSRI(canonicalizeRFC8785({ policy: POLICY, tool: 'report_outcome', params }));

describe("an outcome report's proof under a v0.4 policy (v0.4 §15.3)", () => {
  it('under a mandate: over JCS({ mandate, action, params, noTool: true }), and the verifier records it', async () => {
    const { t, guard, reports, answers, grant } = await setup();
    const mandate = grant();
    await guard.call('create_refund', { amount: 100 }, () => 'refunded');

    const viaEvent = t.decisions[0]!.viaEvent;
    expect(t.decisions[0]).toMatchObject({ decision: 'allow', mandate: mandate.id });
    expect(reports[0]).toMatchObject({ agentDid: AGENT, mandate: mandate.id, viaEvent, outcome: 'completed' });
    expect(reports[0]).not.toHaveProperty('policy');
    expect(decodePoP(reports[0]!.pop!).payload!.call_digest).toBe(
      limitsOutcomeCallDigest({ mandate: mandate.id }, 'report_outcome', limitsOutcomeParams(viaEvent, 'completed')),
    );
    expect(answers).toEqual([{ recorded: {} }]);
    expect(t.outcomes).toEqual([{ viaEvent, outcome: 'completed' }]);
  });

  it('under the policy alone: over JCS({ policy, action, params, noTool: true })', async () => {
    const { t, guard, reports, answers } = await setup();
    await guard.call('list_refunds', { limit: 5 }, () => 'three refunds');

    const viaEvent = t.decisions[0]!.viaEvent;
    expect(reports[0]).toMatchObject({ agentDid: AGENT, policy: POLICY, viaEvent, outcome: 'completed' });
    expect(reports[0]).not.toHaveProperty('mandate');
    const signed = decodePoP(reports[0]!.pop!).payload!.call_digest;
    expect(signed).toBe(limitsOutcomeCallDigest({ policy: POLICY }, 'report_outcome', limitsOutcomeParams(viaEvent, 'completed')));
    // Not a tool call's input, which a call of a tool named `report_outcome` would sign.
    expect(signed).not.toBe(bareDigest(limitsOutcomeParams(viaEvent, 'completed')));
    expect(answers).toEqual([{ recorded: {} }]);
    expect(t.outcomes).toEqual([{ viaEvent, outcome: 'completed' }]);
  });

  it('a report signed the old way is refused, under the policy and under a mandate', async () => {
    const { t, key, guard, grant } = await setup();
    const reportOutcome = vi.spyOn(t.verifier, 'reportOutcome');
    const mandate = grant();
    // Two decisions to report against: `check` decides and reports nothing.
    const listed = await guard.check('list_refunds', { limit: 5 });
    const refunded = await guard.check('create_refund', { amount: 100 });
    expect([listed.decision, refunded.decision]).toEqual(['allow', 'allow']);
    expect(reportOutcome).not.toHaveBeenCalled();

    // A tool call's wrapper under the policy: `{ policy, action, params }`, no fourth member.
    const params = limitsOutcomeParams(listed.decisionId!, 'completed');
    const old = await popOver(t, key, () => bareDigest(params));
    expect(await t.verifier.reportOutcome({ agentDid: AGENT, policy: POLICY, viaEvent: listed.decisionId!, outcome: 'completed', pop: old.pop })).toEqual({ rejected: 'call_digest_mismatch' });

    // A tool call's wrapper under a mandate: `mandate` where a report writes `mandate`, and no fourth member.
    const underMandate = limitsOutcomeParams(refunded.decisionId!, 'completed');
    const { pop } = await popOver(t, key, () => callDigest(mandate.id, 'report_outcome', underMandate), mandate.id);
    expect(await t.verifier.reportOutcome({ agentDid: AGENT, mandate: mandate.id, viaEvent: refunded.decisionId!, outcome: 'completed', pop })).toEqual({ rejected: 'call_digest_mismatch' });
    expect(t.outcomes).toEqual([]);

    // The same reports, signed as v0.4 signs them, are recorded.
    const now = await popOver(t, key, () => limitsOutcomeCallDigest({ policy: POLICY }, 'report_outcome', params));
    expect(await t.verifier.reportOutcome({ agentDid: AGENT, policy: POLICY, viaEvent: listed.decisionId!, outcome: 'completed', pop: now.pop })).toEqual({ recorded: {} });
    // And a proof is good once: its nonce is spent.
    expect(await t.verifier.reportOutcome({ agentDid: AGENT, policy: POLICY, viaEvent: listed.decisionId!, outcome: 'completed', pop: now.pop })).toMatchObject({ rejected: expect.any(String) });
    expect(t.outcomes).toHaveLength(1);
  });
});

describe('a failed outcome is reported as a code, never the tool’s own text (v0.4 §15.8.1)', () => {
  const named = (name: string, message = SECRET) => Object.assign(new Error(message), { name });
  const CASES: [string, unknown, (typeof CALL_FAILED_REASONS)[number]][] = [
    ['an abort', named('AbortError'), 'tool_timed_out'],
    ['a timeout', named('TimeoutError'), 'tool_timed_out'],
    ['a socket that timed out', Object.assign(new Error(SECRET), { code: 'ETIMEDOUT' }), 'tool_timed_out'],
    ['a fetch whose cause timed out', new TypeError('fetch failed', { cause: Object.assign(new Error(SECRET), { code: 'UND_ERR_HEADERS_TIMEOUT' }) }), 'tool_timed_out'],
    ["MCP's request timeout", Object.assign(new Error(SECRET), { code: -32001 }), 'tool_timed_out'],
    ['HTTP 408', Object.assign(new Error(SECRET), { status: 408 }), 'tool_timed_out'],
    ['HTTP 402, the provider declining', Object.assign(new Error(SECRET), { status: 402 }), 'tool_refused'],
    ['HTTP 403 on the response', Object.assign(new Error(SECRET), { response: { status: 403 } }), 'tool_refused'],
    ['an error marked as a refusal', Object.assign(new Error(SECRET), { reason: 'tool_refused' }), 'tool_refused'],
    ['HTTP 500', Object.assign(new Error(SECRET), { statusCode: 500 }), 'tool_error'],
    ['a plain error', new Error(SECRET), 'tool_error'],
    ['a thrown string', SECRET, 'tool_error'],
    ['a reason that is no code', Object.assign(new Error(SECRET), { reason: SECRET }), 'tool_error'],
  ];

  it.each(CASES)('%s is reported as its code, and the text stays with the caller', async (_what, error, code) => {
    expect(failureReason(error)).toBe(code);
    const { t, guard, reports, answers } = await setup();
    // The caller still gets the tool's own error, as thrown.
    await expect(guard.call('list_refunds', { limit: 5 }, () => Promise.reject(error))).rejects.toBe(error);

    const viaEvent = t.decisions[0]!.viaEvent;
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ viaEvent, outcome: 'failed', error: code });
    expect(JSON.stringify(reports[0])).not.toContain('4242');
    expect(JSON.stringify(reports[0])).not.toContain('ana@example.test');
    // The proof binds the code, not the text.
    expect(decodePoP(reports[0]!.pop!).payload!.call_digest).toBe(limitsOutcomeCallDigest({ policy: POLICY }, 'report_outcome', limitsOutcomeParams(viaEvent, 'failed', code)));
    expect(answers).toEqual([{ recorded: {} }]);
    expect(t.outcomes).toEqual([{ viaEvent, outcome: 'failed', error: code }]);
  });

  it('`settle` takes the code from a caller that can tell, with or without the text', async () => {
    const { t, guard, reports } = await setup();
    const a = await guard.check('list_refunds', { limit: 1 });
    await guard.settle(a, { error: SECRET, reason: 'tool_refused' });
    const b = await guard.check('list_refunds', { limit: 2 });
    await guard.settle(b, { reason: 'tool_timed_out' });
    expect(t.outcomes.map((o) => o.error)).toEqual(['tool_refused', 'tool_timed_out']);
    expect(JSON.stringify(reports)).not.toContain('4242');
  });

  it('every code sent is one of the protocol’s', () => {
    for (const [, error, code] of CASES) expect(CALL_FAILED_REASONS).toContain(failureReason(error) satisfies typeof code);
  });

  it("Claude hooks: an MCP result the tool marked `isError` is a refusal; `PostToolUseFailure` is the tool's error", async () => {
    const scene = await agentScene({ lookup_order: 'allow' });
    const settle = vi.spyOn(scene.via.guard, 'settle');
    const held = new Map<string, { decisionId?: string; mandate?: string }>();
    const pending: PendingCalls = { put: (id, c) => void held.set(id, c), take: (id) => held.get(id) };
    const hooks = claudeHooks(scene.via, pending, (s) => s, () => undefined);
    for (const id of ['t1', 't2']) await hooks.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'mcp__orders__lookup_order', tool_input: {}, tool_use_id: id });
    await hooks.postToolUse({ hook_event_name: 'PostToolUse', tool_name: 'mcp__orders__lookup_order', tool_use_id: 't1', tool_response: { isError: true, content: [{ type: 'text', text: SECRET }] } });
    await hooks.postToolUse({ hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__orders__lookup_order', tool_use_id: 't2', error: SECRET });
    expect(settle.mock.calls.map(([, result]) => result)).toEqual([{ error: SECRET, reason: 'tool_refused' }, { error: SECRET }]);
    await scene.close();
  });
});
