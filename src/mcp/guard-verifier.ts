/**
 * The `GuardVerifier` that speaks MCP — so `ViaGuard` runs against the Humanos connector
 * (`apps/mcp`) the way it runs against the in-process gateway or the mini-platform.
 *
 * Three tool calls map onto the three seam methods, each naming the agent. Two things about the
 * mapping are deliberate:
 *
 *  - **`verify` sends the mandate's URN (`mandate`), never the mandate.** The platform is the store; it loads
 *    its own copy, scoped to the organization the API key belongs to. A presented copy would be
 *    redundant at best and, tampered, a thing the verifier would have to distrust anyway.
 *  - **No `pop` when Humanos holds the agent's key** (v0.3 §16.14): the connector challenges and signs for the agent
 *    itself, under the agent key the client holds. An agent that holds its own key and sends none is refused.
 *  - **A deny arrives as a RESULT, not a tool error.** The connector answers `verify` with a
 *    `VerifyOutcome` whatever the decision, so the guard consumes it directly. `isError` on
 *    `challenge` / `report_outcome` means the request could not be answered (an agent outside the
 *    caller's organization, a caller without an org key), which is thrown.
 *
 * Also here, the agent's startup questions: `getMandates` ("which mandates do I hold?"), with the
 * pinned action's rules so the guard's advisory pre-flight has something to evaluate; `getPolicy`
 * ("what does my organization's policy let me do?"); and `policyMandates`, the guard's mandate
 * source built on both.
 */
import type { ViaMcpClient } from './client.js';
import type { CallMandate, MandateSource } from '../guard.js';
import type { ActionRule, ViaEvent, ViaMandateCredential } from '../sdk.js';
import { unwrapUserParamValues } from '../sdk.js';
import type { ChallengeGrant, CompiledLike, GuardVerifier, MandateRequestHint, ReportOutcomeInput, VerifyInput, VerifyOutcome } from '../types.js';

/** Raised when the connector could not answer a verifier call — distinct from a deny. */
export class McpVerifierError extends Error {
  constructor(
    public readonly tool: string,
    public readonly detail: string,
  ) {
    super(`${tool}: ${detail}`);
    this.name = 'McpVerifierError';
  }
}

function parse<T>(tool: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new McpVerifierError(tool, `unparseable answer: ${text.slice(0, 200)}`);
  }
}

/** A refusal the connector states as `<reason>: <sentence>`: a decision about the agent, not a fault. */
const REFUSAL = /^([a-z][a-z0-9_]*): /;

/** The authority a call names on the wire (v0.4 §15.8): the mandate, by its URN, or with none the policy. */
const authorityOf = (input: { mandate?: string; policy?: string }): Record<string, string> =>
  input.mandate ? { mandate: input.mandate } : input.policy ? { policy: input.policy } : {};

export class McpGuardVerifier implements GuardVerifier {
  constructor(private readonly client: ViaMcpClient) {}

  /**
   * The challenge for one call of the agent, naming the organization's policy. An agent the connector refuses to
   * challenge (`actor_unresolvable: …`, its operator walk reaching no organization) is answered `refused`.
   */
  async challenge(input: { agentDid: string; mandate?: string }): Promise<ChallengeGrant | { refused: string }> {
    const r = await this.client.callTool('challenge', { agentDid: input.agentDid, ...(input.mandate ? { mandate: input.mandate } : {}) });
    if (r.isError) {
      const refused = REFUSAL.exec(r.text)?.[1];
      if (refused) return { refused };
      throw new McpVerifierError('challenge', r.text);
    }
    return parse<ChallengeGrant>('challenge', r.text);
  }

  async verify(input: VerifyInput): Promise<VerifyOutcome> {
    const r = await this.client.callTool('verify', {
      agentDid: input.agentDid,
      ...authorityOf(input),
      tool: input.tool,
      params: input.params,
      ...(input.pop ? { pop: input.pop } : {}),
      ...(input.audience ? { audience: input.audience } : {}),
      // v0.4 §15.3 — under a v0.4 policy: the digest of the definition the call was made from. Sent even when empty,
      // so a call that names no definition is refused by the verifier, not by an argument's absence.
      ...(input.toolDigest !== undefined ? { toolDigest: input.toolDigest } : {}),
    });
    if (r.isError) throw new McpVerifierError('verify', r.text);
    return parse<VerifyOutcome>('verify', r.text);
  }

  /**
   * `"0.3"` where the connector still decides calls the v0.3 way and says so in `get_policy`; nothing otherwise. Asked
   * by the guard only when Humanos holds the agent's key, where it has no challenge to read.
   */
  async policyVersion(input: { agentDid: string }): Promise<string | undefined> {
    return (await getPolicy(this.client, input.agentDid)).specVersion;
  }

  async reportOutcome(input: ReportOutcomeInput): Promise<{ recorded: unknown } | { rejected: string }> {
    const r = await this.client.callTool('report_outcome', {
      agentDid: input.agentDid,
      ...authorityOf(input),
      decisionEvent: input.decisionEvent,
      outcome: input.outcome,
      ...(input.error ? { error: input.error } : {}),
      ...(input.pop ? { pop: input.pop } : {}),
    });
    if (r.isError) throw new McpVerifierError('report_outcome', r.text);
    return parse<{ recorded: ViaEvent } | { rejected: string }>('report_outcome', r.text);
  }
}

/** One held mandate, as `get_mandate` returns it. */
export interface HeldMandate {
  mandate: ViaMandateCredential;
  /**
   * The pinned, published action version — `content` holds the rules the guard pre-flights, and the tools it
   * covers (`tools`, v0.3 §0.6.1) when it lists them.
   */
  action: { urn: string; content: { rules?: ActionRule[]; tools?: string[] } } | null;
}

/** A held mandate ready for the guard: its pinned action's rules as the `CompiledLike` the pre-flight takes. */
export type GuardMandate = CallMandate & { compiled: CompiledLike; action: HeldMandate['action'] };

/**
 * The ACTIVE mandates bound to an agent, from the platform's record — with each one's action
 * shaped as the `CompiledLike` the guard takes.
 */
export async function getMandates(client: ViaMcpClient, did: string): Promise<GuardMandate[]> {
  const r = await client.callTool('get_mandate', { did });
  if (r.isError) throw new McpVerifierError('get_mandate', r.text);
  const held = parse<HeldMandate[]>('get_mandate', r.text);
  return held.map((h) => ({
    mandate: h.mandate,
    action: h.action,
    compiled: { actionVersion: { rules: h.action?.content.rules ?? [] } },
  }));
}

/**
 * v0.4 §15.4 — a limit of a v0.4 policy as the agent it applies to reads it (`get_policy`): its conditions, without any
 * that names agents and without its CEL. A rule the agent can never pass is not listed: the tool's `access` then says
 * what its calls get.
 */
export interface AgentLimitRule {
  conditions: { left: string; operator: string; value?: unknown; right?: string; measure?: string }[];
  otherwise?: 'mandate';
}

/** A tool's access as the organization's policy sets it for the agent (v0.3 §21.1); `not_set`: its default decides. */
export type ToolAccess = 'allow' | 'rules' | 'mandate' | 'deny' | 'not_set';

/** `get_policy`'s answer: the organization's policy as the agent's own calls meet it, for the tools it declared. */
export interface AgentPolicy {
  agent: string;
  /** Not the protocol's (v0.4 §15.7: a policy has no marker). `"0.3"` from a connector that decides the v0.3 way. */
  specVersion?: string;
  /** A refusal every call meets whatever the tool (`actor_suspended`, …); absent when the agent may act. */
  standing?: string;
  /** `default`: what a tool no entry names gets (v0.3 §21.1; v0.4 §15.1: `allow`, `deny` or `mandate`). */
  policy: { id: string; version: number; default: 'allow' | 'deny' | 'mandate' } | null;
  /** v0.4 — the limits on every call of this agent, whatever the tool. */
  rules?: AgentLimitRule[];
  tools: {
    tool: string;
    service?: string;
    access: ToolAccess;
    /** What the access means for the agent, in one sentence. v0.3 only. */
    meaning?: string;
    /** v0.4 §15.3 — the tool's key (`server/name`, `own/name` for a tool declared under no service). */
    key?: string;
    /** v0.4 §15.3 — the digest of the definition a member reviewed: what a call's `toolDigest` must be. */
    digest?: string;
    version?: number;
    nameOnly?: true;
    /** v0.4 — the limits on this agent's calls of the tool. */
    rules?: AgentLimitRule[];
    /** v0.4 §15.6 — a mandate covers it only for one call. */
    oneCall?: true;
    /** v0.4 §15.2 — no call under a mandate without the reviewer's agreement (the policy's flag, §15.11). */
    reviewerRequired?: true;
    /** The same, as a connector built before 2026-12-18 answers it. */
    reviewer?: 'required';
    /** v0.4 §14.3 — per parameter, the kinds of personal data that may be filled into it. */
    fill?: Record<string, string | string[]>;
    /** `rules`: every control the call must pass, its rules in words and its limits. */
    controls?: { id: string; name: string; rules: string[]; limits: { name: string; value: unknown; description?: string }[] }[];
    /** `mandate`: the mandate controls made for the tool, narrowed to the one the policy names when it names one. */
    mandateControls?: { id: string; name: string }[];
    /** `mandate`: what to ask a person for (`requestMandate`). */
    request?: MandateRequestHint;
  }[];
}

/** What the organization's policy lets the agent do with each tool it declared (the connector's `get_policy`). */
export async function getPolicy(client: ViaMcpClient, agentDid: string): Promise<AgentPolicy> {
  const r = await client.callTool('get_policy', { agentDid });
  if (r.isError) throw new McpVerifierError('get_policy', r.text);
  return parse<AgentPolicy>('get_policy', r.text);
}

/**
 * How well a held mandate covers a tool: 3 when it names the tool (the person's `allowed_tools`, or the pinned
 * action's `tools`, v0.3 §0.6.1), 2 when its pinned action lists no tools and declares every parameter given, 1 for a
 * plain authorization, 0 not at all. A mandate whose `allowed_tools`, or whose action's `tools`, leaves the tool out
 * never covers it: the person already said no, or the action would refuse it `tool_not_covered`.
 */
export function mandateCoverage(h: GuardMandate, tool: string, params: string[], key?: string): number {
  // v0.4 §15.2 — a mandate marked 0.4 lists its tools by their key, and covers those alone.
  if ((h.mandate as { specVersion?: string }).specVersion === '0.4') {
    const listed = h.mandate.credentialSubject.mandate.tools ?? {};
    return key !== undefined && Object.prototype.hasOwnProperty.call(listed, key) ? 3 : 0;
  }
  const up = unwrapUserParamValues(h.mandate.credentialSubject.mandate.userParams as never);
  if (Array.isArray(up.allowed_tools)) return (up.allowed_tools as unknown[]).includes(tool) ? 3 : 0;
  if (!h.action) return 1;
  const listed = h.action.content?.tools;
  if (Array.isArray(listed)) return listed.includes(tool) ? 3 : 0;
  const declared = ((h.action.content ?? {}) as { executionParams?: Record<string, unknown> }).executionParams ?? {};
  // A tool with no parameters says nothing about which action is its: only an exact match or an authorization.
  return params.length > 0 && params.every((p) => p in declared) ? 2 : 0;
}

/**
 * The held mandate that best covers a tool (`mandateCoverage`), one pinning a `preferred` action version first: the
 * controls the policy names for the tool.
 */
export function coveringMandate(tool: string, params: string[], held: GuardMandate[], preferred: string[] = [], key?: string): GuardMandate | undefined {
  let best: GuardMandate | undefined;
  let bestRank = 0;
  for (const h of held) {
    const covers = mandateCoverage(h, tool, params, key);
    const rank = covers && h.action && preferred.includes(h.action.urn) ? covers + 3 : covers;
    if (rank > bestRank) {
      best = h;
      bestRank = rank;
    }
  }
  return best;
}

export interface PolicyMandatesOptions {
  /**
   * Which held mandate a call presents, for a tool the policy leaves to a person's mandate. `preferred`: the action
   * versions the policy names for it. Default: `coveringMandate` over the call's parameters.
   */
  pick?: (call: { tool: string; params: Record<string, unknown>; key?: string }, held: GuardMandate[], preferred: string[]) => GuardMandate | undefined;
}

/** `policyMandates`' source, with what it last read. */
export interface PolicyMandates extends MandateSource {
  /** Read the policy and the held mandates again, for the calls after. */
  read(): Promise<{ policy: AgentPolicy; held: GuardMandate[] }>;
  /** What a person must grant for a tool the policy leaves to a mandate (`get_policy`'s `request`); none for any other. */
  requestFor(tool: string): Promise<MandateRequestHint | undefined>;
}

/**
 * The guard's mandate source over the connector (v0.3 §21.3): it reads `get_policy` and `get_mandate` once and keeps
 * them, and presents a held mandate only for a tool the policy leaves to a person's mandate: one under the controls
 * it names, or any covering the tool when it names none. Every other tool presents none: the policy decides it alone.
 * A `mandate_required` refusal reads both again, and the guard presents the call once more if a mandate now fits:
 * the policy changed, or a person has just granted one. The refusal itself is the fact then, so a tool the agent
 * never declared gets a covering mandate too.
 */
export function policyMandates(client: ViaMcpClient, agentDid: string, opts: PolicyMandatesOptions = {}): PolicyMandates {
  const pick = opts.pick ?? ((call, held, preferred) => coveringMandate(call.tool, Object.keys(call.params).filter((k) => k !== 'tool'), held, preferred, call.key));
  let state: Promise<{ policy: AgentPolicy; held: GuardMandate[] }> | undefined;
  const read = (): Promise<{ policy: AgentPolicy; held: GuardMandate[] }> => {
    const reading = Promise.all([getPolicy(client, agentDid), getMandates(client, agentDid)]).then(([policy, held]) => ({ policy, held }));
    state = reading;
    // A failed read is not kept: the next call reads again.
    reading.catch(() => {
      if (state === reading) state = undefined;
    });
    return reading;
  };

  return {
    read,
    async requestFor(tool) {
      const { policy } = await (state ?? read());
      return policy.tools.find((t) => t.tool === tool && t.access === 'mandate')?.request;
    },
    async mandateFor(call, retry) {
      const { policy, held } = await (retry || !state ? read() : state);
      // Under a v0.4 policy a tool is its key: two services may each have a tool of one name.
      const entries = policy.tools.filter((t) => (t.key !== undefined && call.key !== undefined ? t.key === call.key : t.tool === call.tool));
      const delegated = entries.find((t) => t.access === 'mandate');
      // A held v0.4 mandate that lists the tool is presented at once: one presented for a tool the
      // policy settles itself is never loaded (v0.4 §15.4), and waiting for the refusal would cost a round trip.
      const listed = call.key !== undefined && held.some((h) => (h.mandate as { specVersion?: string }).specVersion === '0.4' && mandateCoverage(h, call.tool, [], call.key) > 0);
      if (!delegated && !retry && !listed) return undefined;
      const preferred = [...(retry?.under ?? []).map((u) => u.id), ...(delegated?.mandateControls ?? []).map((c) => c.id)];
      const candidates = retry?.refused ? held.filter((h) => h.mandate.id !== retry.refused) : held;
      const h = pick(call, candidates, preferred);
      return h && { mandate: h.mandate, compiled: h.compiled };
    },
  };
}
