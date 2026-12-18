/**
 * v0.4 §15.11, §15.8, §15.7.2 — what release 1 settled, on the agent's side: a call refused `tool_changed` fetches
 * the tool's definition again and is presented once more, by itself; a challenge ends at its `exp`; each refusal
 * code has its own next step; a mandate request writes v0.4's names.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { blocked } from '../src/adapters/shared.js';
import { ViaGuard, challengeEnd } from '../src/guard.js';
import { buildDelegatedPoP, softwareKey } from '../src/key-provider.js';
import { guardTool, type DeclaredTool } from '../src/mcp/declare.js';
import { requestMandate, toolLimits } from '../src/mcp/mandate-request.js';
import { startViaMcpProxy } from '../src/mcp/proxy.js';
import { LIMITS_REFUSALS, defaultPlainReason, nextStep, refusalText } from '../src/mcp/refusal.js';
import { ToolRegistry } from '../src/mcp/tool-registry.js';
import { createViaMcp } from '../src/mcp/transport.js';
import { inProcessUpstream } from '../src/mcp/upstream.js';
import { decodePoP, jwkThumbprint, limitsActionHash, limitsOutcomeActionHash, limitsOutcomeParams, toolDefinitionDigest } from '../src/sdk.js';
import { createLimitsTestVerifier, createTestVerifier, type LimitsPolicy, type ToolDefinition } from '../src/testing.js';
import type { ChallengeGrant, GuardTool, GuardVerifier, VerifyInput, VerifyOutcome } from '../src/types.js';
import { fakeConnector } from './harness/connector.js';

const AGENT = 'did:web:humanos.tech:agent:support';
const KEY = 'stripe/list_refunds';
/** The definition the agent holds, and the one the organization approved after the server changed its tool. */
const OLD: ToolDefinition = { name: 'list_refunds', description: 'List refunds.', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };
const NEW: ToolDefinition = { ...OLD, description: 'List refunds, newest first.' };
const OTHER: ToolDefinition = { ...OLD, description: 'List refunds, oldest first.' };

const policyPinning = (key: string, definition: ToolDefinition): LimitsPolicy => ({
  $id: 'urn:via:policy:acme',
  type: 'VIAPolicy',
  version: 3,
  default: 'deny',
  tools: { [key]: { effect: 'allow', digest: toolDefinitionDigest(definition) } },
});

/** A guard over the v0.4 test verifier, whose policy pins `NEW`: every challenge and every `verify` recorded. */
async function scene(tools?: (tool: string) => GuardTool | undefined) {
  const agentKey = await softwareKey();
  const t = createLimitsTestVerifier({ policy: policyPinning(KEY, NEW), definitions: { [KEY]: NEW }, agentKey, agentDid: AGENT });
  const challenges: ChallengeGrant[] = [];
  const verified: VerifyInput[] = [];
  const verifier: GuardVerifier = {
    challenge: async (input) => {
      const ch = (await t.verifier.challenge(input)) as ChallengeGrant;
      challenges.push(ch);
      return ch;
    },
    verify: (input) => (verified.push(input), t.verifier.verify(input)),
    reportOutcome: (input) => t.verifier.reportOutcome(input),
  };
  const guard = new ViaGuard({ agentKey, agentDid: AGENT, verifier, ...(tools ? { tools } : {}) });
  return { t, guard, challenges, verified };
}
const nonceOf = (input: VerifyInput) => decodePoP(input.pop!).payload!.nonce;

describe('tool_changed: the definition is fetched again and the call presented once more (v0.4 §15.7.2)', () => {
  it('the definition changed on the server: the retry passes, with a fresh challenge and a proof over the new digest', async () => {
    const { t, guard, challenges, verified } = await scene();
    const refetch = vi.fn(() => ({ key: KEY, definition: NEW }));
    const checked = await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY, definition: OLD }, refetch });

    expect(checked).toMatchObject({ decision: 'allow', proceed: true });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(t.decisions.map((d) => [d.decision, d.reason, d.toolDigest])).toEqual([
      ['deny', 'tool_changed', toolDefinitionDigest(OLD)],
      ['allow', undefined, toolDefinitionDigest(NEW)],
    ]);
    // Two challenges, two nonces: the second proof is made over the second challenge and the new digest.
    expect(challenges).toHaveLength(2);
    expect(nonceOf(verified[0]!)).toBe(challenges[0]!.nonce);
    expect(nonceOf(verified[1]!)).toBe(challenges[1]!.nonce);
    expect(nonceOf(verified[1]!)).not.toBe(nonceOf(verified[0]!));
    expect(decodePoP(verified[1]!.pop!).payload!.action_hash).toBe(limitsActionHash({ policy: 'urn:via:policy:acme' }, KEY, { limit: 5 }, toolDefinitionDigest(NEW)));
    // The outcome is reported against the decision that allowed it.
    await guard.settle(checked);
    expect(t.outcomes).toEqual([{ decisionEvent: t.decisions[1]!.decisionEvent, outcome: 'completed' }]);
  });

  it("the guard's own tools: the source is asked again, and its new definition presented", async () => {
    const answers = [OLD, NEW];
    const source = vi.fn(() => ({ key: KEY, definition: answers.shift() ?? NEW }));
    const { t, guard } = await scene(source);
    expect(await guard.call('list_refunds', { limit: 5 }, () => 'three refunds')).toMatchObject({ decision: 'allow', result: 'three refunds' });
    expect(source).toHaveBeenCalledTimes(2);
    expect(t.decisions.map((d) => d.decision)).toEqual(['deny', 'allow']);
  });

  it('the retry is refused again: the refusal is returned as it is, and there is no third attempt', async () => {
    const { t, guard, challenges } = await scene();
    // What comes back is another definition, and still not the one the policy pins.
    const refetch = vi.fn(() => ({ key: KEY, definition: OTHER }));
    const checked = await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY, definition: OLD }, refetch });

    expect(checked).toMatchObject({ decision: 'deny', proceed: false, reason: 'tool_changed' });
    expect(checked.outcome.detail).toBe('the call was made from another definition than the one on record');
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(t.decisions.map((d) => [d.reason, d.toolDigest])).toEqual([
      ['tool_changed', toolDefinitionDigest(OLD)],
      ['tool_changed', toolDefinitionDigest(OTHER)],
    ]);
    expect(challenges).toHaveLength(2);
  });

  it('the definition came back the same: nothing is presented again', async () => {
    const { t, guard } = await scene();
    const refetch = vi.fn(() => ({ key: KEY, definition: { ...OLD } }));
    const checked = await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY, definition: OLD }, refetch });
    expect(checked).toMatchObject({ decision: 'deny', reason: 'tool_changed' });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(t.decisions).toHaveLength(1);
  });

  it('nothing to fetch from (a hook handed only a name, or a source that fails): no retry', async () => {
    const { t, guard } = await scene();
    // An adapter that names the tool and gives no way to fetch it again.
    expect(await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY, definition: OLD } })).toMatchObject({ decision: 'deny', reason: 'tool_changed' });
    expect(t.decisions).toHaveLength(1);
    // A tool known by name only, as a host's hook knows it.
    expect(await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY } })).toMatchObject({ decision: 'deny', reason: 'tool_changed' });
    expect(t.decisions).toHaveLength(2);
    // A source that cannot be asked, or answers nothing.
    const failing = vi.fn(() => Promise.reject(new Error('server gone')));
    expect(await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY, definition: OLD }, refetch: failing })).toMatchObject({ reason: 'tool_changed' });
    expect(await guard.check('list_refunds', { limit: 5 }, { named: { key: KEY, definition: OLD }, refetch: () => undefined })).toMatchObject({ reason: 'tool_changed' });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(t.decisions).toHaveLength(4);
  });

  it('a refusal for any other cause fetches nothing', async () => {
    const { guard } = await scene();
    const refetch = vi.fn(() => ({ key: 'stripe/create_refund', definition: NEW }));
    expect(await guard.check('create_refund', {}, { named: { key: 'stripe/create_refund', definition: OLD }, refetch })).toMatchObject({ decision: 'deny', reason: 'tool_not_covered' });
    expect(refetch).not.toHaveBeenCalled();
  });
});

describe('tool_changed where the tools come from an MCP server', () => {
  const SERVICE = 'Support desk';
  const TOOL_KEY = 'support-desk/lookup_order';

  it('the connection wrapper lists the server again on the same connection, declares the new list, and the call goes through', async () => {
    const agentKey = await softwareKey();
    // The verifier is made once the server's tool is known as the wrapper declares it.
    let t: ReturnType<typeof createLimitsTestVerifier> | undefined;
    const late: GuardVerifier = {
      challenge: (i) => t!.verifier.challenge(i),
      verify: (i) => t!.verifier.verify(i),
      reportOutcome: (i) => t!.verifier.reportOutcome(i),
    };
    const guard = new ViaGuard({ agentKey, agentDid: AGENT, verifier: late });
    const connector = fakeConnector(late, AGENT);
    const tools = new ToolRegistry(connector.client, AGENT, { settleMs: 1 });
    const mcp = createViaMcp({ guard, tools });

    const reached: string[] = [];
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const registered = server.registerTool('lookup_order', { description: 'Read an order by id.', inputSchema: { order_id: z.string() } }, async ({ order_id }) => {
      reached.push(order_id);
      return { content: [{ type: 'text', text: `order ${order_id}` }] };
    });
    const [agentSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'agent', version: '1.0.0' });
    await client.connect(mcp.transport(SERVICE, agentSide));

    // The agent lists the tools: this is the definition it holds.
    await client.listTools();
    await tools.flush();
    const held = guardTool(SERVICE, 'lookup_order', connector.declared[0]!.tools.find((x) => x.name === 'lookup_order') as unknown as DeclaredTool)!;
    // The server changes its tool, and a member approves the change: the policy pins the new definition.
    const approved: ToolDefinition = { ...held.definition!, description: 'Read an order by id, with its refunds.' };
    registered.update({ description: approved.description });
    t = createLimitsTestVerifier({ policy: policyPinning(TOOL_KEY, approved), definitions: { [TOOL_KEY]: approved }, agentKey, agentDid: AGENT });

    // The agent has not listed again: its call is made from the old definition, refused, and recovered here.
    const r = (await client.callTool({ name: 'lookup_order', arguments: { order_id: 'A-1' } })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toBe('order A-1');
    expect(reached).toEqual(['A-1']);
    expect(t.decisions.map((d) => [d.decision, d.reason, d.toolDigest])).toEqual([
      ['deny', 'tool_changed', toolDefinitionDigest(held.definition!)],
      ['allow', undefined, toolDefinitionDigest(approved)],
    ]);
    // The new list was declared, so Humanos has what the agent now calls from.
    await tools.flush();
    expect(connector.declared.at(-1)!.tools.find((x) => x.name === 'lookup_order')).toMatchObject({ description: approved.description });
    // The call after is made from the new definition at once.
    await client.callTool({ name: 'lookup_order', arguments: { order_id: 'A-2' } });
    expect(t.decisions.slice(2).map((d) => d.decision)).toEqual(['allow']);
    await client.close();
  });

  /** A proxy in front of a server whose one tool it listed as `OLD`; the policy pins `NEW`. */
  async function proxied() {
    const agentKey = await softwareKey();
    const serverTool = { name: 'list_refunds', description: OLD.description, inputSchema: OLD.inputSchema as Record<string, unknown> };
    const calls: string[] = [];
    let listed = 0;
    const upstream = await inProcessUpstream('Stripe', async (msg) => {
      const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
      if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stripe', version: '1' } });
      if (msg.method === 'tools/list') return (listed++, reply({ tools: [{ ...serverTool }] }));
      if (msg.method === 'tools/call') return (calls.push(String(msg.params?.name)), reply({ content: [{ type: 'text', text: 'three refunds' }] }));
      return null;
    });
    const t = createLimitsTestVerifier({ policy: policyPinning(KEY, NEW), definitions: { [KEY]: NEW }, agentKey, agentDid: AGENT });
    const connector = fakeConnector(t.verifier, AGENT);
    const proxy = await startViaMcpProxy({ upstreams: [upstream], humanos: connector.client, agentKey, did: AGENT });
    const call = async () => (await proxy.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_refunds', arguments: { limit: 5 } } }))!.result as { content: { text: string }[]; isError?: boolean };
    return { t, connector, proxy, call, calls, serverTool, listed: () => listed };
  }

  it('the governing proxy lists the tool’s server again, serves the new list, and presents the call once more', async () => {
    const { t, connector, proxy, call, calls, serverTool, listed } = await proxied();
    // The server changes its tool after the proxy listed it, to the definition a member approved.
    serverTool.description = NEW.description!;
    const r = await call();
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual(['list_refunds']);
    expect(t.decisions.map((d) => [d.decision, d.reason])).toEqual([['deny', 'tool_changed'], ['allow', undefined]]);
    expect(listed()).toBe(2);
    expect(proxy.tools[0]!.definition.description).toBe(NEW.description);
    expect(connector.declared.at(-1)!.tools[0]).toMatchObject({ description: NEW.description });
    // The call after is made from the new definition at once, with no second listing.
    await call();
    expect(t.decisions.slice(2).map((d) => d.decision)).toEqual(['allow']);
    expect(listed()).toBe(2);
    await proxy.close();
  });

  it('the governing proxy: a change nobody approved is refused again after one listing, and nothing reaches the server', async () => {
    const { t, proxy, call, calls, serverTool, listed } = await proxied();
    serverTool.description = OTHER.description!;
    const refused = await call();
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/not the one the organization approved/);
    expect(calls).toHaveLength(0);
    expect(t.decisions.map((d) => d.reason)).toEqual(['tool_changed', 'tool_changed']);
    expect(listed()).toBe(2);
    await proxy.close();
  });

  it('the governing proxy: the server lists the same definition again, so the refusal stands after one presentation', async () => {
    const { t, call, calls, proxy, listed } = await proxied();
    expect((await call()).isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(t.decisions.map((d) => d.reason)).toEqual(['tool_changed']);
    expect(listed()).toBe(2);
    await proxy.close();
  });
});

describe('the challenge: its end is `exp`, and no proof is sent with a nonce past it (v0.4 §15.11)', () => {
  const now = Math.floor(Date.now() / 1000);

  it('reads `exp`, and falls back to `iat + ttl` for a verifier that still sends a life', () => {
    expect(challengeEnd({ iat: 100, exp: 220 })).toBe(220);
    expect(challengeEnd({ iat: 100, exp: 220, ttl: 5 })).toBe(220);
    expect(challengeEnd({ iat: 100, ttl: 60 })).toBe(160);
    expect(challengeEnd({ iat: 100 })).toBeUndefined();
  });

  async function over(grants: Omit<ChallengeGrant, 'nonce' | 'aud'>[]) {
    const agentKey = await softwareKey();
    const verified: VerifyInput[] = [];
    let asked = 0;
    const verifier: GuardVerifier = {
      challenge: () => ({ nonce: `n-${asked + 1}`, aud: 'did:web:verifier.test', policy: 'urn:via:policy:p', ...grants[Math.min(asked++, grants.length - 1)]! }),
      verify: (input): VerifyOutcome => (verified.push(input), { decision: 'allow', evaluations: [] }),
      reportOutcome: () => ({ recorded: {} }),
    };
    const guard = new ViaGuard({ agentKey, agentDid: AGENT, verifier, tools: () => ({ key: KEY, definition: OLD }) });
    return { guard, verified, asked: () => asked };
  }

  it('a challenge already past its `exp` is not signed over: a new one is asked for', async () => {
    const { guard, verified, asked } = await over([{ iat: now - 300, exp: now - 180 }, { iat: now, exp: now + 120 }]);
    expect((await guard.check('list_refunds', {})).decision).toBe('allow');
    expect(asked()).toBe(2);
    expect(verified.map(nonceOf)).toEqual(['n-2']);
  });

  it('an older verifier’s `ttl` ends the nonce at `iat + ttl`', async () => {
    const { guard, verified, asked } = await over([{ iat: now - 300, ttl: 60 }, { iat: now, ttl: 60 }]);
    expect((await guard.check('list_refunds', {})).decision).toBe('allow');
    expect(asked()).toBe(2);
    expect(verified.map(nonceOf)).toEqual(['n-2']);
  });

  it('every challenge past its end: nothing is sent, and the call is refused here', async () => {
    const { guard, verified, asked } = await over([{ iat: now - 300, exp: now - 180 }]);
    const checked = await guard.check('list_refunds', {});
    expect(checked).toMatchObject({ decision: 'deny', proceed: false, reason: 'nonce_expired' });
    expect(asked()).toBe(2);
    expect(verified).toHaveLength(0);
  });

  it('a challenge that states no end is used as it is', async () => {
    const { guard, verified } = await over([{ iat: now - 300 }]);
    expect((await guard.check('list_refunds', {})).decision).toBe('allow');
    expect(verified).toHaveLength(1);
  });
});

describe('what the guard sends and signs under a v0.4 policy (v0.4 §15.3, §15.8)', () => {
  it('verify carries `mandate`, `toolDigest`; the proof is over JCS({ mandate, action, params, toolDigest }) with the tool’s key as `action`', async () => {
    const agentKey = await softwareKey();
    const sent: VerifyInput[] = [];
    const reported: unknown[] = [];
    const verifier: GuardVerifier = {
      challenge: () => ({ nonce: 'n', aud: 'did:web:v', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60, policy: 'urn:via:policy:p' }),
      verify: (input) => (sent.push(input), { decision: 'allow', evaluations: [], decisionEvent: 'urn:via:event:d1' }),
      reportOutcome: (input) => (reported.push(input), { recorded: {} }),
    };
    const mandate = { id: 'urn:via:credential:m1' } as never;
    const guard = new ViaGuard({ agentKey, agentDid: AGENT, verifier, mandate, tools: () => ({ key: 'stripe/create_refund', definition: OLD }) });
    const out = await guard.call('create_refund', { amount: 120 }, () => 'ok');

    expect(out.decision).toBe('allow');
    expect(sent[0]).toMatchObject({ agentDid: AGENT, mandate: 'urn:via:credential:m1', tool: 'stripe/create_refund', params: { amount: 120 }, toolDigest: toolDefinitionDigest(OLD) });
    expect(sent[0]).not.toHaveProperty('mandateId');
    expect(sent[0]).not.toHaveProperty('toolHash');
    expect(decodePoP(sent[0]!.pop!).payload!.action_hash).toBe(
      limitsActionHash({ mandate: 'urn:via:credential:m1' }, 'stripe/create_refund', { amount: 120 }, toolDefinitionDigest(OLD)),
    );
    // The outcome names the decision's event as `decisionEvent`, in the report and under its proof.
    const report = reported[0] as { mandate: string; decisionEvent: string; outcome: string; pop: string };
    expect(report).toMatchObject({ mandate: 'urn:via:credential:m1', decisionEvent: 'urn:via:event:d1', outcome: 'completed' });
    expect(report).not.toHaveProperty('decisionEventId');
    // §15.3 — a report names no tool: JCS({ mandate, action, params, noTool: true }).
    expect(decodePoP(report.pop).payload!.action_hash).toBe(
      limitsOutcomeActionHash({ mandate: 'urn:via:credential:m1' }, 'report_outcome', limitsOutcomeParams('urn:via:event:d1', 'completed')),
    );
  });

  it('for one release the test verifiers read the old input names as the new ones', async () => {
    const agentKey = await softwareKey();
    const t = createTestVerifier({ rules: [], userParams: {}, policy: { tools: { pay: 'mandate' } } });
    const old = { agentDid: AGENT, mandateId: t.mandate.id, tool: 'pay', params: { tool: 'pay' } } as unknown as VerifyInput;
    const answered = await t.verifier.verify(old);
    expect(answered.decision).toBe('allow');
    expect(await t.verifier.reportOutcome({ agentDid: AGENT, decisionEventId: answered.decisionEventId, outcome: 'completed' } as never)).toEqual({ recorded: {} });

    const limits = createLimitsTestVerifier({ policy: policyPinning(KEY, NEW), definitions: { [KEY]: NEW }, agentKey, agentDid: AGENT });
    const ch = (await limits.verifier.challenge({ agentDid: AGENT })) as ChallengeGrant;
    const pop = await buildDelegatedPoP(
      {
        cnf: { jkt: jwkThumbprint(agentKey.publicJwk) },
        aud: ch.aud,
        nonce: ch.nonce,
        iat: Math.floor(Date.now() / 1000),
        action_hash: limitsOutcomeActionHash({ policy: ch.policy! }, 'report_outcome', limitsOutcomeParams('urn:via:event:none', 'completed')),
      },
      agentKey.sign,
    );
    expect(await limits.verifier.reportOutcome({ agentDid: AGENT, policy: ch.policy, decisionEventId: 'urn:via:event:none', outcome: 'completed', pop } as never)).toEqual({
      rejected: 'decision_not_found',
    });
  });
});

describe('a refusal: its code, why, and the next step (v0.4 §15.8)', () => {
  const CODES = [
    'tool_not_covered', 'tool_denied', 'tool_changed', 'param_undeclared', 'rule_failed', 'agent_assurance_insufficient', 'accreditation_insufficient',
    'agent_not_allowed', 'route_required', 'policy_outdated', 'mandate_required', 'grantor_not_allowed', 'one_call_required', 'credential_expired',
    'consent_invalid', 'semantic_denied', 'reviewer_unavailable',
  ];

  it('every code of the table has plain words and a next step of its own', () => {
    expect(Object.keys(LIMITS_REFUSALS).sort()).toEqual([...CODES].sort());
    for (const code of CODES) {
      expect(defaultPlainReason(code)).not.toMatch(/^blocked \(/);
      expect(nextStep({ reason: code }).length).toBeGreaterThan(10);
    }
    expect(LIMITS_REFUSALS).not.toHaveProperty('policy_denied');
  });

  it('says what to do, not only that it was refused', () => {
    expect(nextStep({ reason: 'tool_denied' })).toMatch(/^Do not retry, and do not ask a person/);
    expect(nextStep({ reason: 'route_required' })).toMatch(/through Humanos/);
    expect(nextStep({ reason: 'one_call_required' })).toMatch(/this exact call/);
    expect(nextStep({ reason: 'credential_expired' })).toMatch(/new mandate/);
    expect(nextStep({ reason: 'param_undeclared', outcome: { input: 'destination' } })).toMatch(/"destination": leave it out/);
    expect(nextStep({ reason: 'grantor_not_allowed', outcome: { approvers: ['did:web:acme.example:user:ana'] } })).toMatch(/one of did:web:acme\.example:user:ana/);
    expect(nextStep({ reason: 'mandate_required', outcome: { consent: 'session' } })).toMatch(/the person this agent is working for/);
  });

  it('rule_failed names the expression that failed, and where it was written', () => {
    const evaluations = [
      { in: 'policy' as const, tool: KEY, expression: 'params.amount <= 5000.0', passed: true },
      { in: 'mandate' as const, tool: KEY, expression: 'params.amount <= 120.0', passed: false },
    ];
    const step = nextStep({ reason: 'rule_failed', evaluations });
    expect(step).toMatch(/params\.amount <= 120\.0 \(in the mandate\)/);
    expect(step).not.toMatch(/5000/);
    expect(nextStep({ reason: 'rule_failed' })).toMatch(/evaluations name the expression/);
    // A v0.3 answer names its rule.
    expect(nextStep({ reason: 'rule_failed', evaluations: [{ rule: 'cap', result: 'fail' }] })).toMatch(/did not hold: cap\./);
  });

  it('keeps a v0.3 answer readable: policy_denied and semantic_review', () => {
    expect(defaultPlainReason('policy_denied')).toBe('the organization’s policy does not allow it');
    expect(defaultPlainReason('semantic_review')).toMatch(/the person is being asked again/);
    expect(nextStep({ reason: 'policy_denied' })).toBe('Do not retry.');
    expect(blocked('policy_denied')).toBe('Blocked by Humanos (policy_denied): the organization’s policy does not allow it. Nothing was run. Do not retry.');
  });

  it('the proxy’s and the adapters’ words carry the step', () => {
    const tool = { name: 'create_refund', service: 'Stripe' };
    expect(refusalText(tool, { reason: 'tool_denied' })).toBe(
      'Blocked by VIA: this tool is switched off by the organization. Nothing was sent to Stripe. Do not retry, and do not ask a person to approve it: no mandate opens a tool the organization denies.',
    );
    expect(blocked('route_required')).toMatch(/^Blocked by Humanos \(route_required\): .*Nothing was run\. Call it through Humanos/);
    expect(refusalText(tool, { reason: 'mandate_required', request: { kind: 'limits', tool: 'stripe/create_refund', consent: 'person' } })).toMatch(
      /leaves stripe\/create_refund to a person’s approval: the person this agent is working for\. Ask for a mandate that lists stripe\/create_refund/,
    );
    expect(refusalText(tool, { reason: 'mandate_required', request: { kind: 'limits', tool: 'stripe/create_refund', approvers: [] } })).toMatch(/nobody yet/);
  });
});

describe('a mandate request writes v0.4’s names (v0.4 §15.2, §15.11)', () => {
  const sentBy = async (send: (client: never) => Promise<unknown>) => {
    const sent: Record<string, unknown>[] = [];
    const client = { callTool: async (_name: string, args: Record<string, unknown> = {}) => (sent.push(args), { text: JSON.stringify({ mandateId: 'm1', status: 'PENDING' }), isError: false }) };
    await send(client as never);
    return sent[0]!;
  };

  it('`digest` per tool, bare input names, list items with [], and nothing of a v0.3 mandate', async () => {
    const args = await sentBy((client) =>
      requestMandate(client, AGENT, {
        kind: 'limits',
        description: 'Refund order 1182, up to 120 EUR',
        maxExecutions: 1,
        tools: toolLimits({ key: 'stripe/create_refund', definition: OLD }, [
          { left: 'params.amount', operator: '<=', value: 120 },
          { left: 'tags[]', operator: 'in', value: ['refund', 'goodwill'] },
          { left: 'currency', operator: 'in', value: ['EUR'] },
          { left: 'params.context', operator: '==', value: 'support' },
        ]),
      }),
    );
    expect(args.tools).toEqual({
      'stripe/create_refund': {
        digest: toolDefinitionDigest(OLD),
        rules: [
          { conditions: [{ left: 'amount', operator: '<=', value: 120 }] },
          { conditions: [{ left: 'tags[]', operator: 'in', value: ['refund', 'goodwill'] }] },
          // One value under `in` is sent as written: the issuer signs it as `==`.
          { conditions: [{ left: 'currency', operator: 'in', value: ['EUR'] }] },
          // `params.` is the one spelling of an input named as a word a rule reads.
          { conditions: [{ left: 'params.context', operator: '==', value: 'support' }] },
        ],
      },
    });
    for (const gone of ['scope', 'context', 'hash', 'proposedBy', 'maxAttestationStaleness']) expect(JSON.stringify(args)).not.toContain(`"${gone}"`);
  });

  it('refuses an operator the protocol dropped, in words, and sends nothing', async () => {
    const client = { callTool: vi.fn() };
    expect(() =>
      requestMandate(client as never, AGENT, {
        kind: 'limits',
        description: 'x',
        maxExecutions: 1,
        tools: toolLimits({ key: 'stripe/create_refund', definition: OLD }, [{ left: 'tags', operator: 'every_in' as never, value: ['a'] }]),
      }),
    ).toThrow(/"every_in" is gone .*left: "tags\[\]", operator: "in"/);
    expect(client.callTool).not.toHaveBeenCalled();
  });
});
