import { describe, expect, it } from 'vitest';
import { McpGuardVerifier, McpVerifierError, coveringMandate, getMandates, getPolicy, mandateCoverage, policyMandates, type AgentPolicy, type GuardMandate } from '../src/mcp/guard-verifier.js';
import type { ViaMcpClient, ViaToolResult } from '../src/mcp/client.js';
import type { ViaMandateCredential } from '../src/sdk.js';
import type { MandateRequestHint } from '../src/types.js';

/** A client double: records every tools/call and answers from a script. */
function fakeClient(answers: Record<string, ViaToolResult | ((args: Record<string, unknown>) => ViaToolResult)>) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const client: ViaMcpClient = {
    initialize: async () => ({ serverInfo: { name: 'fake', version: '0' }, protocolVersion: '2025-06-18' }),
    listTools: async () => [],
    callTool: async (name, args = {}) => {
      calls.push({ name, args });
      const a = answers[name];
      if (!a) throw new Error(`unscripted tool ${name}`);
      return typeof a === 'function' ? a(args) : a;
    },
  };
  return { client, calls };
}

const json = (v: unknown): ViaToolResult => ({ text: JSON.stringify(v), isError: false });
const refusal = (text: string): ViaToolResult => ({ text, isError: true });
const AGENT = 'did:web:humanos.tech:agent:abc';
const mandate = { id: 'did:web:humanos.tech::credential:abc' } as ViaMandateCredential;

describe('McpGuardVerifier — the GuardVerifier over the connector', () => {
  it('challenge: names the agent, and the mandate when the call presents one, and returns the grant with the policy', async () => {
    const grant = { nonce: 'agent_x_1_2', aud: 'did:key:zOrg', ttl: 300, iat: 1_757_160_000, policy: 'urn:via:policy:p' };
    const { client, calls } = fakeClient({ challenge: json(grant) });
    const v = new McpGuardVerifier(client);
    expect(await v.challenge({ agentDid: AGENT, mandate: mandate.id })).toEqual(grant);
    await v.challenge({ agentDid: AGENT });
    expect(calls.map((c) => c.args)).toEqual([{ agentDid: AGENT, mandate: mandate.id }, { agentDid: AGENT }]);
  });

  it('challenge: a refusal the connector states as `<reason>: …` is answered refused; anything else throws', async () => {
    const refused = fakeClient({ challenge: refusal('actor_unresolvable: the agent acts for no organization it may, so no policy can decide its calls') });
    expect(await new McpGuardVerifier(refused.client).challenge({ agentDid: AGENT })).toEqual({ refused: 'actor_unresolvable' });

    const fault = fakeClient({ challenge: refusal('No agent did:a is visible to this organization.') });
    await expect(new McpGuardVerifier(fault.client).challenge({ agentDid: 'did:a' })).rejects.toBeInstanceOf(McpVerifierError);
  });

  it('verify: names the agent and sends the mandate ID, NEVER the mandate', async () => {
    const { client, calls } = fakeClient({ verify: json({ decision: 'allow', evaluations: [], decisionEvent: 'urn:e1' }) });
    const out = await new McpGuardVerifier(client).verify({
      agentDid: AGENT,
      mandate: mandate.id,
      tool: 'loads/book_load',
      params: { rate_usd: 900 },
      pop: 'eyJ.pop.sig',
      toolDigest: 'sha256-abc',
    });
    expect(out.decision).toBe('allow');
    expect(out.decisionEvent).toBe('urn:e1');
    // `params` travel exactly as the guard hashed them: the tool's own inputs.
    expect(calls[0]!.args).toEqual({ agentDid: AGENT, mandate: mandate.id, tool: 'loads/book_load', params: { rate_usd: 900 }, pop: 'eyJ.pop.sig', toolDigest: 'sha256-abc' });
  });

  it('verify and report with no mandate: the policy in its place', async () => {
    const { client, calls } = fakeClient({
      verify: json({ decision: 'deny', reason: 'policy_denied', evaluations: [] }),
      report_outcome: json({ recorded: 'urn:o' }),
    });
    const v = new McpGuardVerifier(client);
    expect(await v.verify({ agentDid: AGENT, policy: 'urn:via:policy:p', tool: 't', params: { tool: 't' }, pop: 'p' })).toMatchObject({ reason: 'policy_denied' });
    await v.reportOutcome({ agentDid: AGENT, policy: 'urn:via:policy:p', decisionEvent: 'urn:d', outcome: 'completed', pop: 'p' });
    expect(calls).toEqual([
      { name: 'verify', args: { agentDid: AGENT, policy: 'urn:via:policy:p', tool: 't', params: { tool: 't' }, pop: 'p' } },
      { name: 'report_outcome', args: { agentDid: AGENT, policy: 'urn:via:policy:p', decisionEvent: 'urn:d', outcome: 'completed', pop: 'p' } },
    ]);
  });

  it('verify and report with no pop when Humanos holds the key: no `pop` field at all (v0.3 §16.14)', async () => {
    const { client, calls } = fakeClient({
      verify: json({ decision: 'allow', evaluations: [], decisionEvent: 'urn:d' }),
      report_outcome: json({ recorded: 'urn:o' }),
    });
    const v = new McpGuardVerifier(client);
    await v.verify({ agentDid: AGENT, mandate: mandate.id, tool: 't', params: { tool: 't' } });
    await v.reportOutcome({ agentDid: AGENT, decisionEvent: 'urn:d', outcome: 'completed' });
    expect(calls).toEqual([
      { name: 'verify', args: { agentDid: AGENT, mandate: mandate.id, tool: 't', params: { tool: 't' } } },
      { name: 'report_outcome', args: { agentDid: AGENT, decisionEvent: 'urn:d', outcome: 'completed' } },
    ]);
  });

  it('verify: a DENY is an outcome, not an error', async () => {
    const { client } = fakeClient({ verify: json({ decision: 'deny', reason: 'rule_failed', evaluations: [{ in: 'policy', tool: 't', expression: 'params.amount <= 100.0', passed: false }] }) });
    const out = await new McpGuardVerifier(client).verify({ agentDid: AGENT, mandate: mandate.id, tool: 't', params: { tool: 't' }, pop: 'p' });
    expect(out.decision).toBe('deny');
    expect(out.reason).toBe('rule_failed');
  });

  it('a tool refusal (isError) on report THROWS, with the reason', async () => {
    const { client } = fakeClient({ report_outcome: refusal('mandate verification requires an organization API key') });
    await expect(
      new McpGuardVerifier(client).reportOutcome({ agentDid: AGENT, mandate: mandate.id, decisionEvent: 'urn:e1', outcome: 'completed', pop: 'p' }),
    ).rejects.toThrow(/organization API key/);
  });

  it('reportOutcome: forwards the two-phase params the guard hashed', async () => {
    const { client, calls } = fakeClient({ report_outcome: json({ recorded: { id: 'urn:e2' } }) });
    const r = await new McpGuardVerifier(client).reportOutcome({ agentDid: AGENT, mandate: mandate.id, decisionEvent: 'urn:e1', outcome: 'failed', error: 'boom', pop: 'p' });
    expect(r).toEqual({ recorded: { id: 'urn:e2' } });
    expect(calls[0]!.args).toEqual({ agentDid: AGENT, mandate: mandate.id, decisionEvent: 'urn:e1', outcome: 'failed', error: 'boom', pop: 'p' });
  });

  it('getMandates: hands the guard each held mandate, and nothing else the connector sends with it', async () => {
    const { client, calls } = fakeClient({ get_mandate: json([{ mandate, action: null }, { mandate }]) });
    const held = await getMandates(client, AGENT);
    expect(calls[0]!.args).toEqual({ did: AGENT });
    expect(held).toEqual([{ mandate }, { mandate }]);
  });

  it('getPolicy: asks for the agent', async () => {
    const view: AgentPolicy = { agent: AGENT, policy: { id: 'urn:via:policy:p', version: 0, default: 'allow' }, tools: [] };
    const { client, calls } = fakeClient({ get_policy: json(view) });
    expect(await getPolicy(client, AGENT)).toEqual(view);
    expect(calls[0]).toEqual({ name: 'get_policy', args: { agentDid: AGENT } });
  });
});

describe('policyMandates — a mandate for a tool the policy leaves to one, or one a held mandate lists', () => {
  /** A held mandate marked 0.4 that lists `keys` (v0.4 §15.2). */
  const held = (id: string, keys: string[], specVersion = '0.4'): GuardMandate => ({
    mandate: { id, specVersion, credentialSubject: { mandate: { tools: Object.fromEntries(keys.map((k) => [k, { digest: 'sha256-x', rules: [] }])) } } } as unknown as ViaMandateCredential,
  });
  const policyOf = (tools: AgentPolicy['tools']): AgentPolicy => ({ agent: AGENT, policy: { id: 'urn:via:policy:p', version: 1, default: 'allow' }, tools });

  /** A connector whose policy and held mandates the test changes between reads. */
  function connector(policy: AgentPolicy, mandates: GuardMandate[]) {
    const state = { policy, mandates, fail: false };
    const reads = { get_policy: 0, get_mandate: 0 };
    const { client } = fakeClient({
      get_policy: () => (reads.get_policy++, state.fail ? refusal('down') : json(state.policy)),
      get_mandate: () => (reads.get_mandate++, json(state.mandates)),
    });
    return { client, state, reads };
  }

  it('presents none for a tool the policy allows, refuses, restricts or sets nothing for, when no held mandate lists it', async () => {
    const c = connector(
      policyOf([
        { tool: 'a', key: 'svc/a', access: 'allow' },
        { tool: 'd', key: 'svc/d', access: 'deny' },
        { tool: 'r', key: 'svc/r', access: 'rules' },
        { tool: 'n', key: 'svc/n', access: 'not_set' },
      ]),
      [held('m', ['svc/other'])],
    );
    const source = policyMandates(c.client, AGENT);
    for (const tool of ['a', 'd', 'r', 'n', 'undeclared']) expect(await source.mandateFor({ tool, params: {}, key: `svc/${tool}` })).toBeUndefined();
    expect(c.reads).toEqual({ get_policy: 1, get_mandate: 1 }); // read once, kept
  });

  it('on a retry reads both again and leaves out the mandate refused', async () => {
    const first = held('first', ['svc/wire']);
    const second = held('second', ['svc/wire']);
    const c = connector(policyOf([{ tool: 'wire', key: 'svc/wire', access: 'allow' }]), []);
    const source = policyMandates(c.client, AGENT);
    expect(await source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' })).toBeUndefined();

    // Since the read: the policy now leaves the tool to a mandate, and a person has granted two.
    c.state.policy = policyOf([{ tool: 'wire', key: 'svc/wire', access: 'mandate' }]);
    c.state.mandates = [first, second];
    const retried = await source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' }, { refused: 'first' });
    expect(retried?.mandate.id).toBe('second');
    expect(c.reads).toEqual({ get_policy: 2, get_mandate: 2 });
    // The new read is kept for the calls after.
    expect((await source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' }))?.mandate.id).toBe('first');
    expect(c.reads.get_policy).toBe(2);
  });

  it('on a retry, the refusal is the fact: a tool the policy view does not list still gets a covering mandate', async () => {
    const c = connector(policyOf([]), [held('m', ['svc/undeclared'])]);
    expect((await policyMandates(c.client, AGENT).mandateFor({ tool: 'undeclared', params: {}, key: 'svc/undeclared' }, {}))?.mandate.id).toBe('m');
  });

  it('a failed read is not kept: the next call reads again', async () => {
    const c = connector(policyOf([{ tool: 'wire', key: 'svc/wire', access: 'mandate' }]), [held('m', ['svc/wire'])]);
    c.state.fail = true;
    const source = policyMandates(c.client, AGENT);
    await expect(source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' })).rejects.toBeInstanceOf(McpVerifierError);
    c.state.fail = false;
    expect((await source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' }))?.mandate.id).toBe('m');
  });

  it('says what a Delegate tool needs from the policy it read, and nothing for any other tool', async () => {
    const request: MandateRequestHint = { kind: 'limits', tool: 'svc/issue_credit', approvers: ['did:web:humanos.tech:user:ana'] };
    const c = connector(
      policyOf([
        { tool: 'issue_credit', key: 'svc/issue_credit', access: 'mandate', request },
        { tool: 'search', key: 'svc/search', access: 'allow' },
      ]),
      [],
    );
    const source = policyMandates(c.client, AGENT);
    expect(await source.requestFor('issue_credit')).toEqual(request);
    expect(await source.requestFor('search')).toBeUndefined();
    expect(c.reads).toEqual({ get_policy: 1, get_mandate: 1 });
  });

  // v0.4 §11 — v0.4 is the only version: a mandate of another covers no tool, so it is never presented.
  it('a held mandate marked "0.3" covers nothing, and is never presented', async () => {
    const old = held('old', ['svc/wire'], '0.3');
    expect(mandateCoverage(old, 'svc/wire')).toBe(0);
    expect(coveringMandate([old], 'svc/wire')).toBeUndefined();
    const c = connector(policyOf([{ tool: 'wire', key: 'svc/wire', access: 'mandate' }]), [old]);
    const source = policyMandates(c.client, AGENT);
    expect(await source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' })).toBeUndefined();
    expect(await source.mandateFor({ tool: 'wire', params: {}, key: 'svc/wire' }, {})).toBeUndefined();
  });
});

describe('the connector under a v0.4 policy (limits per tool)', () => {
  const KEY = 'stripe/create_refund';
  const v04 = (id: string, tools: string[]): GuardMandate =>
    ({ mandate: { id, specVersion: '0.4', credentialSubject: { mandate: { tools: Object.fromEntries(tools.map((t) => [t, { digest: 'sha256-x', rules: [] }])) } } } as unknown as ViaMandateCredential });

  // v0.4 §15.3: the call names the definition it was made from, and the wire carries it.
  it('verify: sends the digest of the definition, an empty one included', async () => {
    const { client, calls } = fakeClient({ verify: json({ decision: 'allow', evaluations: [] }) });
    const v = new McpGuardVerifier(client);
    await v.verify({ agentDid: AGENT, policy: 'urn:via:policy:p', tool: KEY, params: { amount: 5 }, pop: 'p', toolDigest: 'sha256-abc' });
    await v.verify({ agentDid: AGENT, policy: 'urn:via:policy:p', tool: KEY, params: {}, pop: 'p', toolDigest: '' });
    expect(calls.map((c) => c.args.toolDigest)).toEqual(['sha256-abc', '']);
  });

  it('verify: hands back what a v0.4 refusal names — the tool, who may grant it, the input, the words', async () => {
    const answer = { decision: 'deny', reason: 'mandate_required', evaluations: [{ in: 'policy', tool: KEY, expression: 'true', passed: true }], tool: KEY, approvers: ['did:web:humanos.tech:user:ana'], policyDigest: 'sha256-d' };
    const { client } = fakeClient({ verify: json(answer) });
    expect(await new McpGuardVerifier(client).verify({ agentDid: AGENT, policy: 'urn:via:policy:p', tool: KEY, params: {}, pop: 'p', toolDigest: 'sha256-abc' })).toEqual(answer);
  });

  // v0.4 §15.2: a v0.4 mandate lists its tools by their key, and covers those alone.
  it('a v0.4 mandate covers the tools it lists by key, and nothing else', () => {
    const held = [v04('m-other', ['stripe/list_refunds']), v04('m-refund', [KEY])];
    expect(coveringMandate(held, KEY)?.mandate.id).toBe('m-refund');
    expect(coveringMandate(held, 'stripe/delete_customer')).toBeUndefined();
    expect(coveringMandate(held)).toBeUndefined(); // with no key, a v0.4 mandate covers nothing
  });

  it('policyMandates: presents a held v0.4 mandate that lists the tool at once, with no refusal first', async () => {
    const policy: AgentPolicy = { agent: AGENT, policy: { id: 'urn:via:policy:p', version: 2, default: 'deny' }, tools: [] };
    const { client } = fakeClient({ get_policy: json(policy), get_mandate: json([{ mandate: v04('m-refund', [KEY]).mandate }]) });
    const source = policyMandates(client, AGENT);
    expect((await source.mandateFor({ tool: 'create_refund', params: { amount: 5 }, key: KEY }))?.mandate.id).toBe('m-refund');
    expect(await source.mandateFor({ tool: 'list_refunds', params: {}, key: 'stripe/list_refunds' })).toBeUndefined();
  });

  // v0.4 (decided 2026-11-19): get_policy answers an agent its own tools by key, with the limits on it.
  it("policyMandates: under a v0.4 policy reads a tool by its key, so a tool of the same name on another service is not mistaken for it", async () => {
    const policy: AgentPolicy = {
      agent: AGENT,
      policy: { id: 'urn:via:policy:p', version: 2, default: 'mandate' },
      rules: [],
      tools: [
        { tool: 'create_refund', service: 'Stripe', key: KEY, access: 'mandate', digest: 'sha256-x', rules: [{ conditions: [{ left: 'amount', operator: '<=', value: 100 }] }], oneCall: true },
        { tool: 'create_refund', service: 'Adyen', key: 'adyen/create_refund', access: 'allow', digest: 'sha256-y', rules: [] },
      ],
    };
    const held = v04('m-refund', [KEY]);
    const { client } = fakeClient({ get_policy: json(policy), get_mandate: json([{ mandate: held.mandate }]) });
    // A picker that would hand over any mandate it is asked for: only the policy's reading decides whether it is asked.
    const source = policyMandates(client, AGENT, { pick: (_call, candidates) => candidates[0] });
    // Stripe's is left to a person: a held mandate is looked for. Adyen's is the policy's own to decide: none is presented.
    expect((await source.mandateFor({ tool: 'create_refund', params: {}, key: KEY }))?.mandate.id).toBe('m-refund');
    expect(await source.mandateFor({ tool: 'create_refund', params: {}, key: 'adyen/create_refund' })).toBeUndefined();
  });
});
