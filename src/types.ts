/**
 * THE WIRE CONTRACT — the shapes an agent exchanges with a VIA platform. They
 * live in the Agent SDK (not the platform) because this is the surface an
 * integrator programs against; any conforming platform (the agent2
 * mini-platform today, the real Humanos endpoints tomorrow) implements them.
 */
import type { ActionRule, CallLayerContext, LimitEvaluation, Review, RuleEvaluation, ToolDefinition, ViaEvent } from './sdk.js';

/**
 * One rule's result: v0.3's, named by its rule, or under a v0.4 policy the rule it ran (v0.4 §15.8):
 * `{ in, app?, tool?, expression, passed, reason? }`.
 */
export type Evaluation = RuleEvaluation | LimitEvaluation;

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
   * outcome against `event?.id ?? decisionEvent ?? decisionEventId`.
   */
  decisionEvent?: string;
  /** v0.3's name for `decisionEvent`: read from a verifier that decides the v0.3 way, never written under v0.4. */
  decisionEventId?: string;
  /**
   * v0.3 §20.3 — what governed the decision: `policy`, `rules`, `semantic`, or `none` when the policy's default
   * allowed a tool it sets nothing for (observed: no rule ran).
   */
  enforcement?: string;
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
   * v0.3 §21.3 — with `mandate_required`: the actions the organization's policy needs the mandate to be under, any one
   * of them. Ask the person for a mandate under one.
   */
  under?: { id: string }[];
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

/** Aggregate exposure metering config (PRD §5.5) — declared at publish time. */
export interface ExposurePolicy {
  /** Commit-class tools whose value accrues against the cap. */
  tools: string[];
  /** The executionParam carrying the exposure amount. */
  param: string;
  /** The mandate userParam holding the cap; absent on the mandate ⇒ no metering. */
  capUserParam: string;
  windowMs: number;
}

/**
 * The slice of a platform's compiled action the GUARD consumes (advisory
 * pre-flight only — the decision always stays with the verifier). Any richer
 * platform compile output satisfies this structurally.
 */
export interface CompiledLike {
  actionVersion: { rules: ActionRule[] };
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
  /** v0.3's form, from a verifier that sends no `exp`: the nonce's life in seconds, from `iat`. */
  ttl?: number;
  /** When it was issued, in epoch seconds. */
  iat: number;
  policy?: string;
  /**
   * Not the protocol's: a policy has no version marker (v0.4 §15.7). Only `"0.3"` is read, from a verifier that still
   * decides calls the v0.3 way (this SDK's v0.3 test double): the call then carries the tool's name in its params
   * and no definition digest. Absent, or anything else: the one way v0.4 writes a call.
   */
  specVersion?: string;
}

/**
 * v0.3 §21.4 — who a call is for and what its PoP binds: the mandate it presents or, with none, the organization's
 * policy. Exactly one of the two.
 */
export interface CallAuthority {
  /** The agent making the call, named on every call. */
  agentDid: string;
  /** The mandate the call is made under, by its URN (v0.4 §15.8; v0.3's wire wrote it `mandateId`). */
  mandate?: string;
  policy?: string;
}

export interface VerifyInput extends CallAuthority {
  tool: string;
  /** Full executionParams INCLUDING the `tool` discriminator — must equal the PoP-hashed params. */
  params: Record<string, unknown>;
  /** The agent's proof of possession. Absent when Humanos holds the agent's key (v0.3 §16.14): it signs for the agent. */
  pop?: string;
  /** v0.3 §16.16 — the party the call goes to, a DID or an `https` origin: an `allow` then carries the call proof. */
  audience?: string;
  /**
   * v0.4 §15.3 — under a v0.4 policy: the digest of the definition the call was made from, which the proof covers.
   * `tool` is then the tool's key (`server/name`) and `params` its own inputs, with no `tool` among them.
   */
  toolDigest?: string;
  now?: Date;
}

export interface ReportOutcomeInput extends CallAuthority {
  /** The URN of the event that recorded the decision (v0.4 §15.8; v0.3's wire wrote it `decisionEventId`). */
  decisionEvent: string;
  outcome: 'completed' | 'failed';
  /**
   * A failure. Under a v0.4 policy its code, one of `ACTION_FAILED_REASONS` (v0.4 §15.8.1), which the gateway signs
   * as the event's `reason`: the tool's own text is never sent. To a v0.3 verifier, the error as the tool gave it.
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
  /**
   * `"0.3"` from a verifier that still decides calls the v0.3 way, as {@link ChallengeGrant.specVersion}; nothing
   * otherwise. Asked only when Humanos holds the agent's key, where the guard has no challenge to read it from.
   */
  policyVersion?(input: { agentDid: string }): string | undefined | Promise<string | undefined>;
  reportOutcome(input: ReportOutcomeInput): Promise<{ recorded: unknown } | { rejected: string }> | { recorded: unknown } | { rejected: string };
}

/**
 * What a call refused `mandate_required` needs a person to grant: a guardrail under one of `actionIds` (the control's
 * version URNs, what a mandate request takes as `actionId`), or with no control an authorization for one call.
 */
export type MandateRequestHint =
  | { kind: 'guardrail'; actionIds: string[] }
  | { kind: 'authorization'; maxExecutions: 1 }
  /** v0.4 §15.8, §15.5.3 — a mandate that lists this tool, from the person served (`consent`) or one of `approvers`. */
  | { kind: 'limits'; tool: string; consent?: 'session' | 'person'; approvers?: string[] };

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

export interface McpToolsList {
  serverName: string;
  tools: McpTool[];
}

/** The platform's extraction answer — a guardrail DRAFT for the developer to complete. */
export interface ExtractedDraft {
  yaml: string;
  notes?: string[];
}
