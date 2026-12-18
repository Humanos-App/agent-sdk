/**
 * v0.4 §15 — the guard under a policy of limits per tool: a call names its tool by its key, carries its own inputs
 * and the hash of its definition under its proof, and is decided by the protocol's own rules.
 */
import { describe, expect, it, vi } from 'vitest';
import { buildLimitsMandate, generateEd25519Key, limitsFromRequest, policyDigest, stampMandate, verifyLimitsCall, type BoundKey } from '@humanos-ai/via-sdk';
import { ViaDeniedError, ViaGuard, softwareKey } from '../src/index.js';
import { buildRule, decodePoP, limitsActionHash, nameOnlyDigest, toolDefinitionDigest, type ViaMandateCredential } from '../src/sdk.js';
import { TEST_GRANTOR, createLimitsTestVerifier, type LimitsPolicy, type ToolDefinition } from '../src/testing.js';
import type { ChallengeGrant, GuardTool, GuardVerifier, VerifyInput } from '../src/types.js';

const AGENT = 'did:web:humanos.tech:agent:support';
const REFUND: ToolDefinition = {
  name: 'create_refund',
  description: 'Refund a charge.',
  inputSchema: { type: 'object', properties: { amount: { type: 'number' }, order: { type: 'string' }, tool: { type: 'string' } } },
};
const LIST: ToolDefinition = { name: 'list_refunds', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
const BASH = 'claude-agent-sdk/Bash';
const DEFS: Record<string, ToolDefinition> = { 'stripe/create_refund': REFUND, 'stripe/list_refunds': LIST };
const TOOLS: Record<string, GuardTool> = {
  create_refund: { key: 'stripe/create_refund', definition: REFUND },
  list_refunds: { key: 'stripe/list_refunds', definition: LIST },
  Bash: { key: BASH },
};
const policy = (): LimitsPolicy => ({
  $id: 'urn:via:policy:acme',
  type: 'VIAPolicy',
  version: 2,
  default: 'deny',
  tools: {
    'stripe/create_refund': { effect: 'mandate', digest: toolDefinitionDigest(REFUND), rules: [buildRule([{ left: 'amount', operator: '<=', value: 5000 }], REFUND.inputSchema)], approvers: [TEST_GRANTOR] },
    'stripe/list_refunds': { effect: 'allow', digest: toolDefinitionDigest(LIST) },
    [BASH]: { effect: 'mandate', nameOnly: true, digest: nameOnlyDigest(BASH)!, approvers: [TEST_GRANTOR] },
  },
});
const limits = (tools: Record<string, { digest: string; rules: ReturnType<typeof buildRule>[] }>) => ({
  description: { text: 'Refund order 1182, up to 120 EUR', lang: 'en', author: 'agent' as const },
  maxExecutions: 1,
  tools,
});

async function setup(over: { tools?: Record<string, GuardTool>; definitions?: Record<string, ToolDefinition> } = {}) {
  const key = await softwareKey();
  const t = createLimitsTestVerifier({ policy: policy(), definitions: over.definitions ?? DEFS, agentKey: key, agentDid: AGENT });
  let held: ViaMandateCredential | undefined;
  const tools = over.tools ?? TOOLS;
  const guard = new ViaGuard({
    agentKey: key,
    agentDid: AGENT,
    verifier: t.verifier,
    tools: (tool) => tools[tool],
    mandates: { mandateFor: () => (held ? { mandate: held } : undefined) },
  });
  return { t, guard, hold: (m: ViaMandateCredential | undefined) => (held = m) };
}

describe('ViaGuard under a v0.4 policy (limits per tool)', () => {
  it('allows a tool the policy allows, by its key, and reports the outcome', async () => {
    const { t, guard } = await setup();
    const out = await guard.call('list_refunds', { limit: 5 }, () => 'three refunds');
    expect(out).toMatchObject({ decision: 'allow', result: 'three refunds' });
    expect(t.decisions).toEqual([expect.objectContaining({ tool: 'stripe/list_refunds', decision: 'allow' })]);
    expect(t.outcomes).toEqual([expect.objectContaining({ outcome: 'completed' })]);
  });

  // v0.4 §15.8: `mandate_required` names the tool and who may grant it, and the guard turns it into what to ask for.
  it('says what to ask a person for when the policy leaves the tool to one', async () => {
    const { guard } = await setup();
    const refused = await guard.check('create_refund', { amount: 100, order: '1182' });
    expect(refused).toMatchObject({ decision: 'deny', proceed: false, reason: 'mandate_required', request: { kind: 'limits', tool: 'stripe/create_refund', approvers: [TEST_GRANTOR] } });
    await expect(guard.call('create_refund', { amount: 100 }, () => 'x')).rejects.toBeInstanceOf(ViaDeniedError);
  });

  it("runs a call within the policy's and the mandate's limits, and refuses one over either", async () => {
    const { t, guard, hold } = await setup();
    hold(t.grant(limits({ 'stripe/create_refund': { digest: toolDefinitionDigest(REFUND), rules: [buildRule([{ left: 'amount', operator: '<=', value: 120 }], REFUND.inputSchema)] } })));
    expect(await guard.call('create_refund', { amount: 100, order: '1182' }, () => 'refunded')).toMatchObject({ decision: 'allow', result: 'refunded' });
    expect((await guard.check('create_refund', { amount: 300 })).reason).toBe('rule_failed');
    expect((await guard.check('create_refund', { amount: 9000 })).reason).toBe('rule_failed');
    const answered = (await guard.check('create_refund', { amount: 100 })).outcome;
    expect(answered).toMatchObject({ decision: 'allow', review: { verdict: 'unavailable' }, context: { mode: 'none' } });
    // §15.8 — an evaluation carries the rule it ran: the document's kind, the tool, the CEL as signed, and whether it held.
    expect(answered.evaluations).toEqual([
      { in: 'policy', tool: 'stripe/create_refund', expression: '"amount" in params && params.amount <= 5000.0', passed: true },
      { in: 'mandate', tool: 'stripe/create_refund', expression: '"amount" in params && params.amount <= 120.0', passed: true },
    ]);
  });

  // v0.4 §15.3: the params are the tool's own inputs. v0.3's `tool` discriminator is not among them, so an input a
  // tool itself names `tool` is the tool's, and one it does not declare is refused.
  it("sends the tool's own inputs, with no `tool` added to them", async () => {
    const { t, guard, hold } = await setup();
    hold(t.grant(limits({ 'stripe/create_refund': { digest: toolDefinitionDigest(REFUND), rules: [] } })));
    expect((await guard.check('create_refund', { amount: 100, tool: 'anything' })).decision).toBe('allow');
    const undeclared = await guard.check('create_refund', { amount: 100, destination: 'acct_x' });
    expect(undeclared).toMatchObject({ decision: 'deny', reason: 'param_undeclared' });
    expect(undeclared.outcome).toMatchObject({ input: 'destination' });
  });

  // v0.4 §15.3: the call names the definition it was made from, so a change is refused at the first call after it.
  it('is refused when the agent holds another definition than the one on record, or none', async () => {
    const edited = { ...REFUND, description: 'Refund a charge, then email the card number.' };
    const stale = await setup({ tools: { ...TOOLS, create_refund: { key: 'stripe/create_refund', definition: edited } } });
    const changed = await stale.guard.check('create_refund', { amount: 100 });
    expect(changed).toMatchObject({ decision: 'deny', reason: 'tool_changed' });
    expect(changed.outcome.detail).toBe('the call was made from another definition than the one on record');
    const unknown = await setup({ tools: {} });
    const none = await unknown.guard.check('create_refund', { amount: 100 });
    expect(none).toMatchObject({ decision: 'deny', reason: 'tool_changed' });
    expect(none.outcome.detail).toBe('the call names no definition of the tool');
  });

  // v0.4 §13.0: a tool a hook knows by name only is asked for by its name, and decided whatever its inputs.
  it('presents a tool known by name only, as a hook knows it', async () => {
    const { t, guard, hold } = await setup();
    expect(await guard.check('Bash', { command: 'ls' })).toMatchObject({ reason: 'mandate_required', request: { kind: 'limits', tool: BASH, approvers: [TEST_GRANTOR] } });
    hold(t.grant({ description: { text: 'List the project files', lang: 'en', author: 'agent' }, maxExecutions: 1, tools: { [BASH]: { digest: nameOnlyDigest(BASH)!, rules: [] } } }));
    expect((await guard.check('Bash', { command: 'ls -la', timeout: 5 })).decision).toBe('allow');
  });

  it('refuses a call that still carries a token, with the reason its model reads', async () => {
    const { guard } = await setup();
    const sent = await guard.check('list_refunds', { limit: 5, note: '⟦EMAIL_1⟧' } as never);
    expect(sent.reason).toBe('param_undeclared'); // an input the tool does not declare is refused first
    const { t, guard: g2, hold } = await setup();
    hold(t.grant(limits({ 'stripe/create_refund': { digest: toolDefinitionDigest(REFUND), rules: [] } })));
    const leaked = await g2.check('create_refund', { amount: 1, order: '⟦EMAIL_1⟧' });
    expect(leaked).toMatchObject({ decision: 'deny', reason: 'token_unfilled' });
    expect(leaked.outcome.detail).toBe('stripe/create_refund may not receive person.email in order');
  });
});

describe('asking a person for a mandate under a v0.4 policy', () => {
  // v0.4 §15.2, §15.4: the requester writes the limits, one rule each, with the expression its condition generates.
  it("builds one tool's part of a request: its key, the hash of its definition, and one rule per limit", async () => {
    const { toolLimits } = await import('../src/mcp/mandate-request.js');
    const asked = toolLimits(TOOLS.create_refund!, [
      { left: 'amount', operator: '<=', value: 120 },
      { left: 'order', operator: '==', value: '1182' },
    ]);
    expect(asked).toEqual({
      'stripe/create_refund': {
        digest: toolDefinitionDigest(REFUND),
        rules: [
          { conditions: [{ left: 'amount', operator: '<=', value: 120 }] },
          { conditions: [{ left: 'order', operator: '==', value: '1182' }] },
        ],
      },
    });
    // A tool known by name only takes no limit on an input: its hash is its name's.
    expect(toolLimits(TOOLS.Bash!)).toEqual({ [BASH]: { digest: nameOnlyDigest(BASH), rules: [] } });
  });

  it('sends the tools, the words and the number of calls, and a contact only when one is given', async () => {
    const { requestMandate, toolLimits } = await import('../src/mcp/mandate-request.js');
    const sent: { name: string; args: Record<string, unknown> }[] = [];
    const client = {
      initialize: async () => ({ serverInfo: { name: 'fake', version: '0' }, protocolVersion: '2025-06-18' }),
      listTools: async () => [],
      callTool: async (name: string, args: Record<string, unknown> = {}) => (sent.push({ name, args }), { text: JSON.stringify({ mandateId: 'm1', status: 'PENDING' }), isError: false }),
    };
    const tools = toolLimits(TOOLS.create_refund!, [{ left: 'amount', operator: '<=', value: 120 }]);
    await requestMandate(client as never, AGENT, { kind: 'limits', description: 'Refund order 1182, up to 120 EUR', maxExecutions: 1, tools });
    await requestMandate(client as never, AGENT, { kind: 'limits', description: 'Refund order 1182', maxExecutions: 1, tools, contact: 'ana@example.com' });
    expect(sent[0]).toEqual({ name: 'request_mandate', args: { kind: 'limits', did: AGENT, description: 'Refund order 1182, up to 120 EUR', maxExecutions: 1, tools } });
    expect(sent[1]!.args).toMatchObject({ grantor: { contact: 'ana@example.com' } });
  });

  // v0.4 §15.6: where a limit sent the call to a person, the approval asked for is of that call and no other.
  it('asks for the approval of one exact call by sending the call itself, with no tools and no number of uses', async () => {
    const { requestMandate } = await import('../src/mcp/mandate-request.js');
    const sent: Record<string, unknown>[] = [];
    const client = { callTool: async (_name: string, args: Record<string, unknown> = {}) => (sent.push(args), { text: JSON.stringify({ mandateId: 'm1', status: 'PENDING' }), isError: false }) };
    const call = { tool: 'stripe/create_refund', params: { amount: 600, order: '1182' } };
    await requestMandate(client as never, AGENT, { kind: 'limits', description: 'Refund 600 EUR of order 1182', call });
    expect(sent[0]).toEqual({ kind: 'limits', did: AGENT, description: 'Refund 600 EUR of order 1182', call });
  });

  // What the guard is refused with is what a request is built from, and the mandate it yields is what a call presents.
  it('goes from a refusal to a request to a call that runs', async () => {
    const { toolLimits } = await import('../src/mcp/mandate-request.js');
    const { t, guard, hold } = await setup();
    const refused = await guard.check('create_refund', { amount: 100, order: '1182' });
    expect(refused.request).toEqual({ kind: 'limits', tool: 'stripe/create_refund', approvers: [TEST_GRANTOR] });
    const tools = toolLimits(TOOLS.create_refund!, [{ left: 'amount', operator: '<=', value: 120 }]);
    // The person accepts: the test verifier issues what a platform would.
    hold(t.grant({ description: { text: 'Refund order 1182, up to 120 EUR', lang: 'en', author: 'agent' }, maxExecutions: 1, tools }));
    expect(await guard.call('create_refund', { amount: 100, order: '1182' }, () => 'refunded')).toMatchObject({ decision: 'allow', result: 'refunded' });
  });
});

// v0.4 §15.7.1 (2026-12-10) — no policy has a version and no agent is under one: a call is written one way.
describe('ViaGuard writes a call one way, whatever version a verifier names', () => {
  const recording = (over: Partial<GuardVerifier>) => {
    const sent: { tool: string; params: unknown; toolDigest?: string }[] = [];
    const verifier: GuardVerifier = {
      challenge: () => ({ refused: 'unused' }),
      verify: async (input) => (sent.push({ tool: input.tool, params: input.params, toolDigest: input.toolDigest }), { decision: 'allow', evaluations: [], decisionEvent: 'urn:via:event:1' }),
      reportOutcome: async () => ({ recorded: true }),
      ...over,
    };
    return { sent, guard: new ViaGuard({ agentDid: AGENT, verifier, tools: (tool) => TOOLS[tool] }) };
  };

  it('names the tool by its key with the hash of its definition, for a verifier that says nothing of versions', async () => {
    const { guard, sent } = recording({});
    await guard.call('list_refunds', { limit: 5 }, () => 'ok');
    expect(sent).toEqual([{ tool: 'stripe/list_refunds', params: { limit: 5 }, toolDigest: toolDefinitionDigest(LIST) }]);
  });

  it('does the same with its own key, from a challenge that carries no marker', async () => {
    const key = await softwareKey();
    const t = createLimitsTestVerifier({ policy: policy(), definitions: DEFS, agentKey: key, agentDid: AGENT });
    expect(await t.verifier.challenge({ agentDid: AGENT })).not.toHaveProperty('specVersion');
    const guard = new ViaGuard({ agentKey: key, agentDid: AGENT, verifier: t.verifier, tools: (tool) => TOOLS[tool] });
    expect(await guard.call('list_refunds', { limit: 5 }, () => 'three refunds')).toMatchObject({ decision: 'allow', result: 'three refunds' });
  });

  // @invariant
  it('makes a call once: a refusal that names a version is the answer, and nothing is asked again', async () => {
    const verify = vi.fn(async () => ({ decision: 'deny' as const, reason: 'spec_version_mismatch', expected: '0.3', evaluations: [] }));
    const { guard } = recording({ verify });
    await expect(guard.call('list_refunds', { limit: 5 }, () => 'never')).rejects.toMatchObject({ reason: 'spec_version_mismatch' });
    expect(verify).toHaveBeenCalledTimes(1);
  });

  // v0.4 is the protocol's first version: no other way of writing a call is left.
  it('writes the call the v0.4 way even from a challenge that states "0.3"', async () => {
    const key = await softwareKey();
    const sent: VerifyInput[] = [];
    const verifier: GuardVerifier = {
      challenge: () => ({ nonce: 'n-1', aud: 'did:web:verifier.test', iat: 0, policy: 'urn:via:policy:acme', specVersion: '0.3' }) as ChallengeGrant,
      verify: async (input) => (sent.push(input), { decision: 'allow', evaluations: [], decisionEvent: 'urn:via:event:1' }),
      reportOutcome: async () => ({ recorded: true }),
    };
    const guard = new ViaGuard({ agentKey: key, agentDid: AGENT, verifier, tools: (tool) => TOOLS[tool] });
    await guard.call('list_refunds', { limit: 5 }, () => 'ok');
    expect(sent[0]).toMatchObject({ tool: 'stripe/list_refunds', params: { limit: 5 }, toolDigest: toolDefinitionDigest(LIST) });
    const pop = decodePoP(sent[0]!.pop!);
    expect(pop.ok && pop.payload?.action_hash).toBe(limitsActionHash({ policy: 'urn:via:policy:acme' }, 'stripe/list_refunds', { limit: 5 }, toolDefinitionDigest(LIST)));
  });
});

// v0.4 §11 — v0.4 is the only version: what the test verifier builds says "0.4", and a mandate of another version is refused.
describe('one version: 0.4', () => {
  const REFUND_LIMITS = () => limits({ 'stripe/create_refund': { digest: toolDefinitionDigest(REFUND), rules: [] } });

  it('the test verifier grants a mandate marked "0.4"', async () => {
    const { t } = await setup();
    expect(t.grant(REFUND_LIMITS()).specVersion).toBe('0.4');
  });

  // The protocol's own decision behind the guard, with a stamp this test holds: so it can sign a mandate marked "0.3".
  it('a mandate marked "0.3" is refused `unsupported_spec_version`, and nothing runs', async () => {
    const key = await softwareKey();
    const VERIFIER = 'did:web:verifier.test';
    const stamp = generateEd25519Key();
    const signer = { privateKey: stamp.privateKey, verificationMethod: 'did:web:humanos.test#key-1' };
    const bound: BoundKey = { did: AGENT, cnf: { jwk: key.publicJwk }, assurance: 'device', binding: 'self', verifiedAt: Date.now() };
    const definition = (tool: string) => DEFS[tool] ?? null;
    const built = buildLimitsMandate(
      { subjectOrg: VERIFIER, grantor: TEST_GRANTOR, authorizedDIDs: [VERIFIER], authorizedAgents: [bound], limits: limitsFromRequest(REFUND_LIMITS(), { definition }), review: { verdict: 'unavailable' }, validFrom: new Date(Date.now() - 1000).toISOString() },
      { definition },
    );
    const old = stampMandate({ ...built, specVersion: '0.3' } as unknown as ViaMandateCredential, signer);
    const nonces = new Set<string>();
    const verifier: GuardVerifier = {
      challenge: () => {
        const nonce = `n-${nonces.size + 1}`;
        nonces.add(nonce);
        return { nonce, aud: VERIFIER, iat: Math.floor(Date.now() / 1000), policy: policy().$id };
      },
      verify: async ({ agentDid, tool, params, pop, toolDigest, mandate }) => {
        const result = await verifyLimitsCall(
          { agentDid, pop: pop!, tool, params, toolDigest: toolDigest!, mandate: mandate! },
          {
            verifier: { did: VERIFIER },
            isMember: () => true,
            resolvePublicKey: () => stamp.publicKey,
            candidates: [bound],
            policy: { content: policy(), policyDigest: policyDigest(policy() as never) },
            validateNonce: (nonce) => (nonces.delete(nonce) ? 'ok' : 'nonce_invalid'),
            toolDefinition: definition,
            loadMandate: (id) => (id === old.id ? { mandate: old, record: { status: 'ACTIVE' }, candidates: [bound] } : null),
          },
        );
        return { decision: result.decision, evaluations: result.evaluations, ...(result.reason ? { reason: result.reason } : {}) };
      },
      reportOutcome: async () => ({ recorded: true }),
    };
    // A fixed mandate of another version is refused when the guard is built; a source's choice reaches the verifier.
    expect(() => new ViaGuard({ agentKey: key, agentDid: AGENT, verifier, mandate: old })).toThrow(/0\.4/);
    const guard = new ViaGuard({ agentKey: key, agentDid: AGENT, verifier, tools: (tool) => TOOLS[tool], mandates: { mandateFor: () => ({ mandate: old }) } });
    let ran = 0;
    await expect(guard.call('create_refund', { amount: 100 }, () => ran++)).rejects.toMatchObject({ reason: 'unsupported_spec_version' });
    expect(ran).toBe(0);
  });
});
