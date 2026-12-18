import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { softwareKey } from '../src/key-provider.js';
import { toolKey } from '../src/sdk.js';
import type { ViaMcpClient } from '../src/mcp/client.js';
import { AGENT_RECORD_HEADER, AGENT_RECORD_META_KEY, CALL_PROOF_HEADER, CALL_PROOF_META_KEY } from '@humanos-ai/via-sdk';
import { callProofExtra, declaredParams, pickMandate, startViaMcpProxy, type ViaMcpProxyConfig } from '../src/mcp/proxy.js';
import type { JsonRpcMessage } from '../src/mcp/server.js';
import { connectUpstream, inProcessUpstream, type Upstream, type UpstreamTool } from '../src/mcp/upstream.js';

// ── stand-in upstream servers: real-shaped tools, every call journalled instead of performed ──
function standin(service: string, tools: UpstreamTool[], fail: string[] = []) {
  const journal: { tool: string; args: Record<string, unknown> }[] = [];
  const metas: unknown[] = []; // each call's `params._meta`, kept apart so the journal stays what the server was asked to do
  const handleRpc = async (msg: JsonRpcMessage): Promise<JsonRpcMessage | null> => {
    const ok = (result: unknown): JsonRpcMessage => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
    switch (msg.method) {
      case 'initialize': return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: service, version: '0' } });
      case 'notifications/initialized': return null;
      case 'tools/list': return ok({ tools });
      case 'tools/call': {
        const name = String(msg.params?.name);
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        journal.push({ tool: name, args });
        metas.push(msg.params?._meta);
        if (fail.includes(name)) return ok({ content: [{ type: 'text', text: `${name} failed upstream` }], isError: true });
        return ok({ content: [{ type: 'text', text: `${service}.${name} ok` }] });
      }
      default: return { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'no' } };
    }
  };
  return { handleRpc, journal, metas };
}
const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties: props, required });
const SLACK: UpstreamTool[] = [
  { name: 'slack_send_message', description: 'Post', inputSchema: obj({ channel_id: { type: 'string' }, message: { type: 'string' } }, ['channel_id', 'message']) },
  { name: 'slack_search_users', description: 'Find people', inputSchema: obj({ query: { type: 'string' } }, ['query']), annotations: { readOnlyHint: true } },
  { name: 'slack_delete_message', inputSchema: obj({ channel_id: { type: 'string' }, message_ts: { type: 'string' } }, ['channel_id', 'message_ts']), annotations: { destructiveHint: true } },
  { name: 'slack_create_canvas', inputSchema: obj({ title: { type: 'string' } }) },
  { name: 'search', inputSchema: obj({ q: { type: 'string' } }) },
];
const GMAIL: UpstreamTool[] = [
  { name: 'send_message', inputSchema: obj({ to: { type: 'array', items: { type: 'string' } }, subject: { type: 'string' }, body: { type: 'string' } }) },
  { name: 'search', inputSchema: obj({ q: { type: 'string' } }) },
];

// ── a stand-in Humanos: decides on the organization's policy first, holds mandates, and checks each one's limits ──
/** A held v0.4 mandate (§15.2): the tools it lists by key, and a stand-in for its limits (not sent over the wire). */
type StandinMandate = { mandate: { id: string; specVersion: '0.4'; credentialSubject: { mandate: { tools: Record<string, unknown> } } }; allows: (params: Record<string, unknown>) => boolean };
const standinMandate = (id: string, keys: string[], allows: StandinMandate['allows']): StandinMandate => ({
  mandate: { id, specVersion: '0.4', credentialSubject: { mandate: { tools: Object.fromEntries(keys.map((k) => [k, { digest: 'sha256-x', rules: [] }])) } } },
  allows,
});
const SLACK_MANDATE = standinMandate(
  'urn:via:credential:slack',
  ['slack/slack_send_message', 'slack/slack_search_users', 'slack/slack_delete_message'],
  (p) => p.channel_id === undefined || p.channel_id === 'C-OK',
);
const GMAIL_MANDATE = standinMandate('urn:via:credential:gmail', ['gmail/send_message'], (p) => !Array.isArray(p.to) || p.to.every((v) => v === 'ana@h.test'));

/** The organization's policy, per tool: allowed, refused, or left to a person's mandate. */
type StandinPolicy = Record<string, 'allow' | 'deny' | 'mandate'>;
const POLICY_URN = 'urn:via:policy:p1';
/** The tools the mandates above are for are left to them; every other tool gets the default. */
const DELEGATED: StandinPolicy = { slack_send_message: 'mandate', slack_search_users: 'mandate', slack_delete_message: 'mandate', send_message: 'mandate' };

function humanos(held: StandinMandate[] = [SLACK_MANDATE, GMAIL_MANDATE], policy: StandinPolicy = DELEGATED, byDefault: 'allow' | 'deny' = 'deny') {
  const declared: Record<string, unknown>[] = [];
  const refuse = new Set<string>(); // services whose declarations the platform refuses
  const verified: Record<string, unknown>[] = [];
  const reported: Record<string, unknown>[] = [];
  const reads = { get_policy: 0, get_mandate: 0 };
  let n = 0;
  const answer = (v: unknown) => ({ text: JSON.stringify(v), isError: false });
  // Like the platform, an allow for a call that names its receiver carries a call proof.
  const decide = (args: Record<string, unknown>) => {
    const d = decided(args);
    return d.decision === 'allow' && args.audience
      ? { ...d, callProof: { decision: `decision-for-${String(args.audience)}`, record: `record-for-${String(args.audience)}` } }
      : d;
  };
  // v0.4 §15.3 — the call names its tool by its key (`server/name`); the policy here is written by the tool's name.
  const decided = (args: Record<string, unknown>): Record<string, unknown> => {
    const key = String(args.tool);
    const set = policy[key.slice(key.lastIndexOf('/') + 1)];
    const effect = set ?? byDefault;
    const lane = { evaluations: [], ...(set ? {} : { unset: true }) };
    if (effect === 'allow') return { decision: 'allow', ...lane, decisionEvent: `urn:via:event:p-${verified.length}` };
    if (effect === 'deny') return { decision: 'deny', reason: 'policy_denied', ...lane };
    const h = held.find((x) => x.mandate.id === args.mandate);
    if (!h || !(key in h.mandate.credentialSubject.mandate.tools)) return { decision: 'deny', reason: 'mandate_required', ...lane, tool: key, consent: 'person' };
    if (!h.allows(args.params as Record<string, unknown>)) return { decision: 'deny', reason: 'rule_failed', evaluations: [] };
    return { decision: 'allow', evaluations: [], decisionEvent: `urn:via:event:d-${verified.length}` };
  };
  const access = (tool: string) => {
    const e = policy[tool];
    return e === undefined ? 'not_set' : e;
  };
  const client: ViaMcpClient = {
    initialize: async () => ({ serverInfo: { name: 'humanos', version: '0' }, protocolVersion: '2025-06-18' }),
    listTools: async () => [],
    callTool: async (name, args = {}) => {
      if (name === 'declare_tools') {
        if ((args.services as string[]).some((s) => refuse.has(s))) return { text: 'declarations are refused', isError: true };
        declared.push(args);
        return answer({ recorded: (args.tools as unknown[]).length });
      }
      if (name === 'get_mandate') {
        reads.get_mandate++;
        return answer(held.map((h) => ({ mandate: h.mandate })));
      }
      if (name === 'get_policy') {
        reads.get_policy++;
        const tools = declared.flatMap((d) => (d.tools as { name: string; service: string }[]).map((t) => ({ tool: t.name, key: toolKey(t.service, t.name)! })));
        // A Delegate tool's request, as the connector words it: a mandate that lists the tool, from the person served.
        const request = (tool: string, key: string) => (policy[tool] === 'mandate' ? { kind: 'limits', tool: key, consent: 'person' } : undefined);
        return answer({
          agent: args.agentDid,
          policy: { id: POLICY_URN, version: 1, default: byDefault },
          tools: tools.map(({ tool, key }) => ({ tool, key, access: access(tool), ...(request(tool, key) ? { request: request(tool, key) } : {}) })),
        });
      }
      // Every organization has a policy (v0 at the least): every challenge names it.
      if (name === 'challenge') {
        const iat = Math.floor(Date.now() / 1000);
        return answer({ nonce: `n-${++n}`, aud: 'did:web:org', iat, exp: iat + 60, policy: POLICY_URN });
      }
      if (name === 'report_outcome') { reported.push(args); return answer({ recorded: { id: `urn:via:event:o-${reported.length}` } }); }
      if (name === 'verify') {
        verified.push(args);
        return answer(decide(args));
      }
      return { text: `unknown tool ${name}`, isError: true };
    },
  };
  return { client, declared, refuse, verified, reported, reads, held };
}

async function setup(
  opts: {
    fail?: string[];
    decorateCall?: ViaMcpProxyConfig['decorateCall'];
    /** The organization's policy, over `DELEGATED`. */
    policy?: StandinPolicy;
    default?: 'allow' | 'deny';
    held?: StandinMandate[];
    /** Where the Slack server is reached, as a remote one would say. */
    origin?: string;
  } = {},
) {
  const slack = standin('Slack', SLACK, opts.fail);
  const gmail = standin('Gmail', GMAIL);
  const h = humanos(opts.held, { ...DELEGATED, ...opts.policy }, opts.default);
  const proxy = await startViaMcpProxy({
    upstreams: [await reachedAt(await inProcessUpstream('Slack', slack.handleRpc), opts.origin), await inProcessUpstream('Gmail', gmail.handleRpc)],
    humanos: h.client,
    agentKey: await softwareKey(),
    did: 'did:web:humanos.tech:agent:proxy',
    ...(opts.decorateCall ? { decorateCall: opts.decorateCall } : {}),
  });
  let id = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await proxy.handleRpc({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }))!.result as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join(''), isError: r.isError === true };
  };
  return { proxy, slack, gmail, h, call };
}

describe('the governing proxy — ViaGuard in front of MCP servers', () => {
  it('merges the servers into one surface, prefixing only a name two services share, and declares each service as its server describes it', async () => {
    const { proxy, h } = await setup();
    const list = (await proxy.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as { tools: { name: string; annotations?: unknown }[] };
    expect(list.tools.map((t) => t.name)).toEqual(['slack_send_message', 'slack_search_users', 'slack_delete_message', 'slack_create_canvas', 'slack__search', 'send_message', 'gmail__search']);
    expect(list.tools.find((t) => t.name === 'slack_delete_message')!.annotations).toEqual({ destructiveHint: true });
    expect(h.declared.map((d) => d.services)).toEqual([['Slack'], ['Gmail']]);
    const gmailDeclared = h.declared[1]!.tools as Record<string, unknown>[];
    // the schema verbatim, never flattened, and the server it came from
    expect(gmailDeclared.find((t) => t.name === 'send_message')).toEqual({ name: 'send_message', inputSchema: GMAIL[0]!.inputSchema, service: 'Gmail', server: { name: 'Gmail', version: '0' } });
    // declared under the upstream's real name (rules speak of real names), with the name the agent calls it by
    expect(gmailDeclared.find((t) => t.name === 'search')).toMatchObject({ calledAs: 'gmail__search' });
    const slackDeclared = h.declared[0]!.tools as Record<string, unknown>[];
    expect(slackDeclared.find((t) => t.name === 'slack_search_users')).toMatchObject({ description: 'Find people', annotations: { readOnlyHint: true } });
  });

  it('allow: the call reaches the server, and its outcome is reported', async () => {
    const { call, slack, h } = await setup();
    expect(await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' })).toEqual({ text: 'Slack.slack_send_message ok', isError: false });
    expect(slack.journal).toEqual([{ tool: 'slack_send_message', args: { channel_id: 'C-OK', message: 'hi' } }]);
    expect(h.verified[0]).toMatchObject({ mandate: 'urn:via:credential:slack', tool: 'slack/slack_send_message' });
    expect(h.reported[0]).toMatchObject({ outcome: 'completed' });
  });

  it('deny: nothing reaches the server — another channel, or a tool the person did not allow', async () => {
    const { call, slack } = await setup({ policy: { slack_create_canvas: 'mandate' } });
    const other = await call('slack_send_message', { channel_id: 'C-GENERAL', message: 'hi' });
    expect(other.isError).toBe(true);
    expect(other.text).toMatch(/Blocked by VIA: .*Nothing was sent to Slack/);
    const canvas = await call('slack_create_canvas', { title: 'x' });
    expect(canvas).toMatchObject({ isError: true });
    expect(canvas.text).toMatch(/No mandate covers slack_create_canvas \(Slack\)/);
    expect(slack.journal).toEqual([]);
  });

  it('the guarded "where" rule lets a tool without the target through', async () => {
    const { call, slack } = await setup();
    expect((await call('slack_search_users', { query: 'ana' })).isError).toBe(false);
    expect(slack.journal.map((j) => j.tool)).toEqual(['slack_search_users']);
  });

  it('picks the mandate per call: Gmail\'s runs under the Gmail mandate, every recipient checked', async () => {
    const { call, gmail, h } = await setup();
    expect((await call('send_message', { to: ['ana@h.test'], subject: 's', body: 'b' })).isError).toBe(false);
    expect(h.verified.at(-1)).toMatchObject({ mandate: 'urn:via:credential:gmail' });
    expect((await call('send_message', { to: ['ana@h.test', 'x@elsewhere.test'], subject: 's', body: 'b' })).isError).toBe(true);
    expect(gmail.journal).toHaveLength(1);
  });

  it('reads the policy and the mandates once at start, and again on a mandate_required: a mandate a person has just granted is presented', async () => {
    const { call, slack, h } = await setup({ held: [GMAIL_MANDATE] });
    expect(h.reads).toEqual({ get_policy: 1, get_mandate: 1 });
    h.held.push(SLACK_MANDATE); // the person grants it after the proxy started
    expect(await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' })).toEqual({ text: 'Slack.slack_send_message ok', isError: false });
    expect(h.verified.map((v) => v.mandate ?? v.policy)).toEqual([POLICY_URN, 'urn:via:credential:slack']);
    expect(h.reads).toEqual({ get_policy: 2, get_mandate: 2 });
    expect(slack.journal).toHaveLength(1);
  });

  it('decorateCall: what it returns rides the call as _meta — it is given the decision, and runs only for a call that will be sent', async () => {
    const seen: string[] = [];
    const { call, slack } = await setup({
      decorateCall: ({ tool, mandateId, outcome }) => {
        seen.push(tool.upstreamName);
        return { meta: { 'test.example/decision': { id: outcome.decisionEvent, decision: outcome.decision, mandateId } } };
      },
    });
    await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' });
    expect(slack.metas).toEqual([{ 'test.example/decision': { id: 'urn:via:event:d-1', decision: 'allow', mandateId: 'urn:via:credential:slack' } }]);
    // the arguments are the server's, untouched: what was added sits beside them
    expect(slack.journal).toEqual([{ tool: 'slack_send_message', args: { channel_id: 'C-OK', message: 'hi' } }]);
    await call('slack_send_message', { channel_id: 'C-GENERAL', message: 'hi' }); // denied
    expect(seen).toEqual(['slack_send_message']);
    expect(slack.journal).toHaveLength(1);
  });

  it('without decorateCall, a call the verifier made no proof for carries no _meta', async () => {
    const { call, slack } = await setup();
    await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' });
    expect(slack.metas).toEqual([undefined]);
  });

  it("names a remote server's https origin as the receiver, and carries the allow's call proof in _meta", async () => {
    const origin = 'https://mcp.slack.example';
    const { call, slack, h } = await setup({ origin });
    await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' });
    expect(h.verified[0]).toMatchObject({ audience: origin });
    expect(slack.metas).toEqual([
      { [CALL_PROOF_META_KEY]: `decision-for-${origin}`, [AGENT_RECORD_META_KEY]: `record-for-${origin}` },
    ]);
    // the arguments are the server's, untouched
    expect(slack.journal).toEqual([{ tool: 'slack_send_message', args: { channel_id: 'C-OK', message: 'hi' } }]);
  });

  // @invariant
  it.each([
    ['an in-process server', undefined],
    ['a plain http server', 'http://localhost:8080'],
  ])('names no receiver for %s, so its calls carry no proof', async (_case, origin) => {
    const { call, slack, h } = await setup(origin ? { origin } : {});
    await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' });
    expect(h.verified[0]).not.toHaveProperty('audience');
    expect(slack.metas).toEqual([undefined]);
  });

  it('callProofExtra: both tokens in _meta, and in the headers Streamable HTTP sends', () => {
    expect(callProofExtra({ decision: 'allow', evaluations: [], callProof: { decision: 'd', record: 'r' } })).toEqual({
      meta: { [CALL_PROOF_META_KEY]: 'd', [AGENT_RECORD_META_KEY]: 'r' },
      headers: { [CALL_PROOF_HEADER]: 'd', [AGENT_RECORD_HEADER]: 'r' },
    });
    expect(callProofExtra({ decision: 'allow', evaluations: [] })).toBeUndefined();
  });

  it('an upstream error is the server\'s own answer, and reported as a failed outcome', async () => {
    const { call, h } = await setup({ fail: ['slack_send_message'] });
    expect(await call('slack_send_message', { channel_id: 'C-OK', message: 'hi' })).toEqual({ text: 'slack_send_message failed upstream', isError: true });
    expect(h.reported[0]).toMatchObject({ outcome: 'failed' });
  });
});

// ── a proxy over Slack and part of Gmail, whose tool lists the tests change ──
async function live() {
  const slackTools = [...SLACK];
  const gmailTools = [GMAIL[0]!]; // no name shared with Slack, yet
  const h = humanos();
  const proxy = await startViaMcpProxy({
    upstreams: [await inProcessUpstream('Slack', standin('Slack', slackTools).handleRpc), await inProcessUpstream('Gmail', standin('Gmail', gmailTools).handleRpc)],
    humanos: h.client,
    agentKey: await softwareKey(),
    did: 'did:web:humanos.tech:agent:proxy',
  });
  h.declared.length = 0; // what the start declared is the first test's business, not these
  const names = async (): Promise<string[]> => ((await proxy.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as { tools: { name: string }[] }).tools.map((t) => t.name);
  return { proxy, slackTools, gmailTools, h, names };
}
const pin: UpstreamTool = { name: 'slack_pin', inputSchema: obj({ message_ts: { type: 'string' } }) };

describe('a call the policy decides alone', () => {
  it('allowed, it reaches the server, and its outcome is reported against the policy', async () => {
    const { call, slack, h } = await setup({ policy: { slack_create_canvas: 'allow' } });
    expect(await call('slack_create_canvas', { title: 'Q4' })).toEqual({ text: 'Slack.slack_create_canvas ok', isError: false });
    expect(slack.journal).toEqual([{ tool: 'slack_create_canvas', args: { title: 'Q4' } }]);
    expect(h.verified[0]).toMatchObject({ policy: POLICY_URN, agentDid: 'did:web:humanos.tech:agent:proxy', tool: 'slack/slack_create_canvas' });
    expect(h.verified[0]).not.toHaveProperty('mandate');
    expect(h.reported[0]).toMatchObject({ policy: POLICY_URN, agentDid: 'did:web:humanos.tech:agent:proxy', outcome: 'completed', decisionEvent: 'urn:via:event:p-1' });
  });

  it('a tool the policy sets nothing for gets its default: allowed, it runs', async () => {
    const { call, slack } = await setup({ default: 'allow' });
    expect((await call('slack_create_canvas', { title: 'Q4' })).isError).toBe(false);
    expect(slack.journal).toHaveLength(1);
  });

  it.each([
    ['the policy refuses it', { slack_create_canvas: 'deny' } as StandinPolicy, /Blocked by VIA: the organization’s policy does not allow it/],
    ['its default refuses it', {} as StandinPolicy, /Blocked by VIA: the organization’s policy does not allow it/],
    [
      'the policy leaves it to a person, and no mandate covers it',
      { slack_create_canvas: 'mandate' } as StandinPolicy,
      /No mandate covers slack_create_canvas \(Slack\).*Ask for a mandate that lists slack\/slack_create_canvas/,
    ],
  ])('sends nothing when %s', async (_case, policy, said) => {
    const { call, slack } = await setup({ policy });
    const out = await call('slack_create_canvas', { title: 'Q4' });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(said);
    expect(slack.journal).toEqual([]);
  });
});

describe('refresh: the agent says its tools changed', () => {
  it('declares again only the service whose tools changed, and nothing when none did', async () => {
    const { proxy, slackTools, h } = await live();
    slackTools.push(pin);

    await proxy.refresh();
    expect(h.declared.map((d) => d.services)).toEqual([['Slack']]);
    expect(await proxy.refresh()).toEqual([]);
    expect(h.declared).toHaveLength(1);
  });

  it('serves the new tools, and declares again a service whose tool now carries a prefix', async () => {
    const { proxy, gmailTools, h, names } = await live();
    gmailTools.push(GMAIL[1]!); // Gmail's search: Slack has one too

    await proxy.refresh('Gmail');

    expect(await names()).toEqual(expect.arrayContaining(['slack__search', 'gmail__search']));
    expect(h.declared.map((d) => d.services)).toEqual([['Slack'], ['Gmail']]);
    expect((h.declared[0]!.tools as Record<string, unknown>[]).find((t) => t.name === 'search')).toMatchObject({ calledAs: 'slack__search' });
  });

  it('declares a service whose server lists no tools any more with none, so Humanos marks them absent', async () => {
    const { proxy, gmailTools, h } = await live();
    gmailTools.length = 0;

    await proxy.refresh();

    expect(h.declared).toEqual([{ did: 'did:web:humanos.tech:agent:proxy', tools: [], services: ['Gmail'] }]);
    expect(proxy.declared).toEqual({ services: ['Slack'], tools: SLACK.length });
  });

  it('a refused declaration leaves the new tools callable, and they are declared on the next refresh', async () => {
    const { proxy, slackTools, h, names } = await live();
    h.refuse.add('Slack');
    slackTools.push(pin);

    await expect(proxy.refresh()).rejects.toThrow(/declare_tools refused for Slack/);
    expect(await names()).toContain('slack_pin');

    h.refuse.clear();
    await proxy.refresh();
    expect(h.declared.map((d) => d.services)).toEqual([['Slack']]);
  });
});

describe('mandate selection and parameter declaration', () => {
  const tool = (name: string, props: Record<string, unknown>) => ({ exposedName: name, upstreamName: name, service: 'S', upstream: {} as never, definition: { name, inputSchema: obj(props) } });
  const held = (id: string, keys: string[], specVersion = '0.4') =>
    ({ mandate: { id, specVersion, credentialSubject: { mandate: { tools: Object.fromEntries(keys.map((k) => [k, { digest: 'sha256-x', rules: [] }])) } } } }) as never;

  // v0.4 §15.2 — a mandate lists its tools by key, and covers those alone.
  it('presents a held mandate that lists the tool by its key, and none that lists only others', () => {
    const t = tool('post', { channel: { type: 'string' } });
    expect((pickMandate(t, [held('others', ['s/read']), held('names-it', ['s/post'])]) as { mandate: { id: string } }).mandate.id).toBe('names-it');
    expect(pickMandate(t, [held('others', ['s/read'])])).toBeUndefined();
    // A mandate of another version covers nothing (v0.4 §11).
    expect(pickMandate(t, [held('old', ['s/post'], '0.3')])).toBeUndefined();
  });

  it('JSON Schema flattens to the declared shape: one type word, required, a list\'s element type', () => {
    expect(declaredParams({ properties: { to: { type: 'array', items: { type: 'string' } }, n: { type: ['number', 'null'], description: 'count' } }, required: ['to'] })).toEqual({
      to: { type: 'array', required: true, items: 'string' },
      n: { type: 'number', description: 'count' },
    });
  });
});

describe('upstream over stdio', () => {
  it('spawns the server, completes the handshake, lists and calls', async () => {
    const u = await connectUpstream({ service: 'Echo', command: process.execPath, args: [fileURLToPath(new URL('./fixtures/stdio-standin.mjs', import.meta.url))] });
    const tools = await u.listTools();
    expect(tools.map((t) => t.name)).toEqual(['echo']);
    expect(tools[0]!.annotations).toEqual({ readOnlyHint: true });
    expect(await u.callTool('echo', { text: 'hi' })).toEqual({ content: [{ type: 'text', text: 'echo:{"text":"hi"}' }] });
    await u.close();
  });
});

describe('upstream over stdio: the server behind it', () => {
  it('knows the server it reached by its command name, never its arguments', async () => {
    const u = await connectUpstream({ service: 'Echo', command: process.execPath, args: [fileURLToPath(new URL('./fixtures/stdio-standin.mjs', import.meta.url))] });
    expect(u.server).toEqual({ transport: 'stdio', host: basename(process.execPath), name: 'standin', version: '0' });
    await u.close();
  });
});

describe('upstream over Streamable HTTP', () => {
  it('per-call headers and _meta reach the server; a header the transport or the credential set is never replaced', async () => {
    const calls: { headers: Record<string, unknown>; params: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const msg = JSON.parse(body) as JsonRpcMessage;
        if (msg.method === 'tools/call') calls.push({ headers: req.headers, params: msg.params ?? {} });
        if (msg.id === undefined) return void res.writeHead(202).end();
        const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'h', version: '0' } } : { content: [{ type: 'text', text: 'ok' }] };
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      const u = await connectUpstream({ service: 'H', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: 'Bearer upstream' } });
      // the server by its host and origin only: never the URL's path, query or the credential
      expect(u.server).toEqual({ transport: 'http', host: '127.0.0.1', origin: `http://127.0.0.1:${port}`, name: 'h', version: '0' });
      await u.callTool('echo', { text: 'hi' }, { meta: { 'test.example/decision': 'd-1' }, headers: { 'X-Decision': 'd-1', authorization: 'Bearer other', 'content-type': 'text/plain' } });
      await u.callTool('echo', { text: 'again' });
      expect(calls[0]!.headers).toMatchObject({ 'x-decision': 'd-1', authorization: 'Bearer upstream', 'content-type': 'application/json' });
      expect(calls[0]!.params).toEqual({ name: 'echo', arguments: { text: 'hi' }, _meta: { 'test.example/decision': 'd-1' } });
      // per call means per call: the next one carries neither
      expect(calls[1]!.headers['x-decision']).toBeUndefined();
      expect(calls[1]!.params).toEqual({ name: 'echo', arguments: { text: 'again' } });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

/** An upstream as a remote server reached at `origin` would be. */
async function reachedAt(upstream: Upstream, origin?: string): Promise<Upstream> {
  return origin ? { ...upstream, server: { ...upstream.server, transport: 'http', origin } } : upstream;
}
