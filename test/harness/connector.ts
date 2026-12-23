/**
 * A stand-in Humanos connector over `policyVerifier`: the connector's tools (`challenge`, `verify`,
 * `report_outcome`, `get_policy`, `get_mandate`, `declare_tools`, `register_challenge`, `register`) answered by the
 * in-process verifier, so code that talks to the connector (the proxy, `via()`) runs against the test policy.
 *
 * In process it is a `ViaMcpClient`; `serveConnector` puts the same one on HTTP, checking each request's HMAC as the
 * platform does, for agents in another process (a hook, the `humanos proxy` binary). Both record into the same
 * state, so a test reads one set of decisions whichever process made them. `down` makes every call fail, as when
 * Humanos cannot be reached.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ViaAgentKey } from '../../src/key-provider.js';
import { signRequest, type ViaMcpClient } from '../../src/mcp/client.js';
import { decodePoP, jwkThumbprint, limitsActionHash, limitsOutcomeActionHash, limitsOutcomeParams, verifyPoPSignature } from '../../src/sdk.js';
import type { CallAuthority, GuardVerifier, VerifyOutcome } from '../../src/types.js';

/** A tool's access in the test policy: allowed, not allowed, or left to a person's mandate. */
export type TestAccess = 'allow' | 'deny' | 'mandate';

/** The policy the test verifier names in each challenge. */
export const TEST_POLICY = 'urn:via:policy:test';

/** One call the test verifier decided. */
export interface TestDecision {
  /** The tool as the call named it: its key (`server/name`) when the guard knew it, else its name. */
  tool: string;
  decision: VerifyOutcome['decision'];
  reason?: string;
  decisionEvent: string;
  /** The mandate the call presented; none when it bound the policy. */
  mandate?: string;
}

/** One outcome reported to the test verifier. */
export interface TestOutcome {
  decisionEvent: string;
  outcome: 'completed' | 'failed';
  error?: string;
}

export interface PolicyVerifierOptions {
  /** The agent's key: each proof is checked against it. Absent: Humanos holds the key, and calls come with no proof. */
  agentKey?: Pick<ViaAgentKey, 'publicJwk'>;
  /** Each tool's access, by its name (the part of a key after its last `/`). A tool it names nothing for is allowed. */
  tools?: Record<string, TestAccess>;
  /** The mandates a call may present for a tool left to a person's mandate, by id: each one allows it. */
  mandates?: string[];
}

/**
 * A verifier deciding on a policy of tool accesses alone, the way a v0.4 call is written (v0.4 §15.3): the proof over
 * `{ mandate | policy, tool, params, toolDigest }`, an outcome report's over `{ mandate | policy, action, params,
 * noTool: true }` with params `{ decisionEvent, outcome, error? }`.
 * It checks no definition and no limit: `createLimitsTestVerifier` runs the protocol's own decision.
 */
export function policyVerifier(opts: PolicyVerifierOptions = {}): { verifier: GuardVerifier; decisions: TestDecision[]; outcomes: TestOutcome[] } {
  const { agentKey } = opts;
  const jkt = agentKey && jwkThumbprint(agentKey.publicJwk);
  const nonces = new Set<string>();
  const decisions: TestDecision[] = [];
  const outcomes: TestOutcome[] = [];

  /** With no proof the connector refuses the request outright unless Humanos holds the key, and so does this: it throws. */
  async function popOk(pop: string | undefined, authority: CallAuthority, actionHashOf: (a: CallAuthority) => string): Promise<boolean> {
    if (!pop) {
      if (agentKey) throw new Error('no `pop`: an agent holding its own key must present a proof-of-possession');
      return true;
    }
    if (!agentKey) return false;
    const d = decodePoP(pop);
    if (!d.ok) return false;
    const p = d.payload as { nonce?: string; action_hash?: string; cnf?: { jkt?: string } };
    if (p.cnf?.jkt !== jkt || !(await verifyPoPSignature(pop, agentKey.publicJwk))) return false;
    if (!p.nonce || !nonces.delete(p.nonce)) return false;
    if (!authority.mandate && authority.policy !== TEST_POLICY) return false;
    return p.action_hash === actionHashOf(authority);
  }

  const verifier: GuardVerifier = {
    challenge: () => {
      const nonce = randomUUID();
      nonces.add(nonce);
      const iat = Math.floor(Date.now() / 1000);
      return { nonce, aud: 'did:web:verifier.test', iat, exp: iat + 60, policy: TEST_POLICY };
    },
    verify: async (input) => {
      const { tool, params, pop, toolDigest, mandate, policy, agentDid } = input;
      const authority: CallAuthority = { agentDid, ...(mandate ? { mandate } : {}), ...(policy ? { policy } : {}) };
      const decisionEvent = `urn:via:event:${randomUUID()}`;
      const answer = (o: Omit<VerifyOutcome, 'decisionEvent'>): VerifyOutcome => {
        decisions.push({ tool, decision: o.decision, ...(o.reason ? { reason: o.reason } : {}), decisionEvent, ...(mandate ? { mandate } : {}) });
        return { ...o, decisionEvent };
      };
      const covers = (a: CallAuthority) => limitsActionHash(a.mandate ? { mandate: a.mandate } : { policy: a.policy! }, tool, params, toolDigest ?? '');
      if (!(await popOk(pop, authority, covers))) return answer({ decision: 'deny', reason: 'pop_invalid', evaluations: [] });
      const set = opts.tools?.[tool.slice(tool.lastIndexOf('/') + 1)];
      if (!set) return answer({ decision: 'allow', evaluations: [], unset: true });
      if (set === 'allow') return answer({ decision: 'allow', evaluations: [] });
      if (set === 'deny') return answer({ decision: 'deny', reason: 'policy_denied', evaluations: [] });
      if (mandate && opts.mandates?.includes(mandate)) return answer({ decision: 'allow', evaluations: [] });
      return answer({ decision: 'deny', reason: 'mandate_required', evaluations: [] });
    },
    reportOutcome: async (input) => {
      const { decisionEvent, outcome, error, pop, mandate, policy, agentDid } = input;
      const authority: CallAuthority = { agentDid, ...(mandate ? { mandate } : {}), ...(policy ? { policy } : {}) };
      const params = limitsOutcomeParams(decisionEvent, outcome, error);
      const covers = (a: CallAuthority) => limitsOutcomeActionHash(a.mandate ? { mandate: a.mandate } : { policy: a.policy! }, 'report_outcome', params);
      if (!(await popOk(pop, authority, covers))) return { rejected: 'pop_invalid' };
      if (!decisions.some((d) => d.decisionEvent === decisionEvent)) return { rejected: 'decision_not_found' };
      outcomes.push({ decisionEvent, outcome, ...(error ? { error } : {}) });
      return { recorded: {} };
    },
  };
  return { verifier, decisions, outcomes };
}

export interface FakeConnector {
  client: ViaMcpClient;
  declared: { services: string[]; tools: Record<string, unknown>[] }[];
  /** True: every call fails as an unreachable connector would. */
  down: boolean;
}

/** `policy`: each tool's access, as `get_policy` reports it (the verifier decides by its own copy). */
export function fakeConnector(verifier: GuardVerifier, did: string, policy: Record<string, string> = {}): FakeConnector {
  const declared: FakeConnector['declared'] = [];
  const json = (v: unknown) => ({ text: JSON.stringify(v), isError: false });
  const fake: FakeConnector = {
    declared,
    down: false,
    client: {
      initialize: async () => ({ serverInfo: { name: 'humanos', version: '0' }, protocolVersion: '2025-06-18' }),
      listTools: async () => [],
      callTool: async (tool, args = {}) => {
        if (fake.down) throw new Error('fetch failed: connect ECONNREFUSED (the test connector is down)');
        switch (tool) {
          case 'challenge': return json(await verifier.challenge(args as never));
          case 'verify': return json(await verifier.verify(args as never));
          case 'report_outcome': return json(await verifier.reportOutcome(args as never));
          case 'get_policy': return json({ agent: did, tools: Object.entries(policy).map(([tool, access]) => ({ tool, access })) });
          case 'get_mandate': return json([]);
          case 'register_challenge': return json({ regNonce: 'reg-nonce', aud: 'did:web:humanos.tech' });
          case 'register': return json({ did, keyId: `${did}#key-1`, granted: { assurance: 'pop', binding: 'self' }, existing: false });
          case 'declare_tools': {
            const tools = args.tools as Record<string, unknown>[];
            declared.push({ services: args.services as string[], tools });
            return json({ recorded: tools.length });
          }
          default: return { text: `unknown tool ${tool}`, isError: true };
        }
      },
    },
  };
  return fake;
}

/** The verifier, making a call proof for each allow addressed to an audience, as the platform does. */
export function withCallProof(v: GuardVerifier): GuardVerifier {
  return {
    challenge: (input) => v.challenge(input),
    verify: async (input) => {
      const outcome = await v.verify(input);
      return outcome.decision === 'allow' && input.audience ? { ...outcome, callProof: { decision: 'decision-token', record: 'record-token' } } : outcome;
    },
    reportOutcome: (input) => v.reportOutcome(input),
  };
}

export interface ServedConnector {
  /** `HUMANOS_MCP_URL`. */
  url: string;
  close(): Promise<void>;
}

/** The fake connector on HTTP, as `createViaMcpClient` speaks to the platform: a request signed wrong is refused 401. */
export async function serveConnector(fake: FakeConnector, credentials: { apiKey: string; signatureSecret: string }): Promise<ServedConnector> {
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      void (async () => {
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const timestamp = Number(req.headers['x-timestamp']);
        const signed = req.headers.authorization === `Bearer ${credentials.apiKey}` && req.headers['x-signature'] === signRequest(body, credentials.signatureSecret, timestamp);
        if (!signed) return send(401, { message: 'Invalid signature' });
        const msg = JSON.parse(body) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        const reply = (result: unknown) => send(200, { jsonrpc: '2.0', id: msg.id, result });
        if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'humanos', version: '0' } });
        if (msg.method === 'tools/list') return reply({ tools: [] });
        if (msg.method !== 'tools/call') return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: msg.method } });
        if (fake.down) return send(503, { message: 'the test connector is down' });
        const r = await fake.client.callTool(String(msg.params?.name), msg.params?.arguments ?? {});
        reply({ content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) });
      })().catch((e: unknown) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: e instanceof Error ? e.message : String(e) }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
