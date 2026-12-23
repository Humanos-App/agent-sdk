/**
 * THE WIRE CONTRACT — the shapes an agent exchanges with a VIA platform. They
 * live in the Agent SDK (not the platform) because this is the surface an
 * integrator programs against; any conforming platform (the agent2
 * mini-platform today, the real Humanos endpoints tomorrow) implements them.
 */
import type { CallLayerContext, LimitEvaluation, Review, ToolDefinition, ViaEvent } from './sdk.js';

/** One rule's result: the rule it ran (v0.4 §15.8): `{ in, app?, tool?, expression, passed, reason? }`. */
export type Evaluation = LimitEvaluation;

/** The verifier's answer to one presented tool call: allow or deny. Nobody is asked to confirm a call (v0.3 §17.4). */
export interface VerifyOutcome {
  decision: 'allow' | 'deny';
  reason?: string;
  /** v0.4 §15.7.2 — `true` when the call was decided against the definition on record, the host proving none. */
  toolUnproven?: true;
  /** Each rule's result. Under a v0.4 policy a rule has no name: its result carries its document, tool and expression. */
  evaluations: Evaluation[];
  /** The signed VERIFICATION_* VIAEvent appended to the call's chain. */
  event?: ViaEvent;
  /**
   * v0.4 §15.8 — the URN of the event that recorded the decision. The platform signs it ASYNCHRONOUSLY (Humanos
   * appends chain events through an outbox worker), so at answer time only the URN exists. The guard reports the
   * outcome against `event?.id ?? decisionEvent`.
   */
  decisionEvent?: string;
  /** v0.3 §21.3 — the organization's policy version the call was checked against. */
  policyDigest?: string;
  /** v0.3 §21.3 — no entry of the policy applied to the tool: its `default` decided. */
  unset?: true;
  /**
   * v0.3 §16.16 — with an `allow` for an `audience`: the decision token and the agent's record token, both the
   * platform's, carried unchanged on the call they cover.
   */
  callProof?: { decision: string; record: string };
  /**
   * v0.4 §15.8 — under a v0.4 policy, with `mandate_required`, `grantor_not_allowed` and `one_call_required`: the tool
   * as the policy names it, and who may grant a mandate for it. An empty list: nobody may, until an owner names the
   * tool in the policy.
   */
  tool?: string;
  /** v0.4 §15.5.3 — whose approval the tool asks: the person the agent works for, or members the policy names. */
  consent?: 'session' | 'person';
  approvers?: string[];
  /** v0.4 §15.8, §14.5 — with `param_undeclared` and `token_unfilled`: the input, as a path. */
  input?: string;
  /** v0.4 — in words, where a code alone would mislead; with `token_unfilled`, the reason the model reads. */
  detail?: string;
  /** v0.4 §15.8 — on a decision under a mandate: what the reviewer did, `{ id?, version?, verdict }`. */
  review?: Review;
  /** v0.4 §14.8 — the call's context as Humanos established it. */
  context?: CallLayerContext;
}

/**
 * v0.3 §16.11, §21.4 — the verifier's challenge: a single-use nonce, the DID the PoP names as `aud`, the nonce's end,
 * and the organization's policy, which the PoP binds when the call presents no mandate. A verifier with no policy
 * (the mini-platform) names none, and the guard refuses a call with no mandate `mandate_required`.
 */
export interface ChallengeGrant {
  nonce: string;
  aud: string;
  /** v0.4 §15.11 — when the nonce ends, a NumericDate (epoch seconds). The guard sends no proof made with it after. */
  exp?: number;
  /** When it was issued, in epoch seconds. */
  iat: number;
  policy?: string;
}

/**
 * v0.3 §21.4 — who a call is for and what its PoP binds: the mandate it presents or, with none, the organization's
 * policy. Exactly one of the two.
 */
export interface CallAuthority {
  /** The agent making the call, named on every call. */
  agentDid: string;
  /** The mandate the call is made under, by its URN (v0.4 §15.8). */
  mandate?: string;
  policy?: string;
}

export interface VerifyInput extends CallAuthority {
  /** The tool's key (`server/name`), or its name when the guard was not given the tool. */
  tool: string;
  /** The tool's own inputs, with no `tool` among them — what the PoP hashes. */
  params: Record<string, unknown>;
  /** The agent's proof of possession. Absent when Humanos holds the agent's key (v0.3 §16.14): it signs for the agent. */
  pop?: string;
  /** v0.3 §16.16 — the party the call goes to, a DID or an `https` origin: an `allow` then carries the call proof. */
  audience?: string;
  /** v0.4 §15.3 — the digest of the definition the call was made from, which the proof covers. */
  toolDigest?: string;
  now?: Date;
}

export interface ReportOutcomeInput extends CallAuthority {
  /** The URN of the event that recorded the decision (v0.4 §15.8). */
  decisionEvent: string;
  outcome: 'completed' | 'failed';
  /**
   * A failure: its code, one of `ACTION_FAILED_REASONS` (v0.4 §15.8.1), which the gateway signs as the event's
   * `reason`. The tool's own text is never sent.
   */
  error?: string;
  /** As on `VerifyInput`: absent when Humanos holds the agent's key. */
  pop?: string;
  now?: Date;
}

/**
 * The guard's verifier seam — structural and async-tolerant, so the SAME guard
 * runs against an in-process gateway or an HTTP transport to a remote one.
 */
export interface GuardVerifier {
  /**
   * A challenge for one call of the agent, the mandate's when the call presents one; or why the agent cannot be
   * challenged (`refused`, a reason such as `actor_unresolvable`), which the guard answers as a deny.
   */
  challenge(input: { agentDid: string; mandate?: string }): ChallengeGrant | { refused: string } | Promise<ChallengeGrant | { refused: string }>;
  verify(input: VerifyInput): VerifyOutcome | Promise<VerifyOutcome>;
  reportOutcome(input: ReportOutcomeInput): Promise<{ recorded: unknown } | { rejected: string }> | { recorded: unknown } | { rejected: string };
}

/**
 * What a call refused `mandate_required` needs a person to grant (v0.4 §15.8, §15.5.3): a mandate that lists this
 * tool, from the person served (`consent`) or one of `approvers`.
 */
export type MandateRequestHint = { kind: 'limits'; tool: string; consent?: 'session' | 'person'; approvers?: string[] };

/**
 * v0.4 §15.3 — a tool as the guard names it under a v0.4 policy: its key in the policy (`server/name`), and its
 * definition as the agent holds it. With no definition the tool is known by name only (§13.0), as a host's hook
 * knows it.
 */
export interface GuardTool {
  key: string;
  definition?: ToolDefinition;
}

// ── MCP shapes (the connector's tool surface) ────────────────────────────────

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}
