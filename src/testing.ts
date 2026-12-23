/**
 * `@humanos-ai/agent-sdk/testing` — an in-process verifier for testing an agent without a platform: limits per tool
 * (v0.4 §15), decided by the protocol's own rules.
 *
 * A separate entry point on purpose: the decision is platform machinery and stays out of the main barrel.
 */
import { randomUUID } from 'node:crypto';
import type { ViaMandateCredential } from './sdk.js';
import type { ViaAgentKey } from './key-provider.js';
import type { GuardVerifier, VerifyOutcome } from './types.js';

/** The connector's refusal of a call with no PoP from an agent that holds its own key. */
const NO_POP =
  'no `pop`: an agent holding its own key must present a proof-of-possession; only a credential that registered a custodial agent (v0.3 §16.14) may omit it';

// ── v0.4 §15: limits per tool ────────────────────────────────────────────────

import {
  buildLimitsMandate,
  generateEd25519Key,
  limitsFromRequest,
  limitsOutcomeParams,
  parseToolKey,
  policyDigest,
  stampMandate,
  verifyAgentBinding,
  verifyLimitsCall,
  type BoundKey,
  type LimitsPolicy,
  type MandateLimits,
  type MandateLimitsRequest,
  type SemanticReviewInput,
  type SemanticReviewVerdict,
  type ToolDefinition,
} from '@humanos-ai/via-sdk';

export type { LimitsPolicy, MandateLimits, MandateLimitsRequest, ToolDefinition };

export interface LimitsTestVerifierOptions {
  /** The organization's policy: limits per tool (v0.4 §15.1). */
  policy: LimitsPolicy;
  /**
   * Each tool's definition on record, by its key in the policy (`server/name`). Read at each call, so a test may
   * replace one to play a tool its server changed.
   */
  definitions: Record<string, ToolDefinition>;
  /** The agent's key: every call's proof is checked against it. */
  agentKey: Pick<ViaAgentKey, 'publicJwk'>;
  agentDid: string;
  /** The reviewer over a call under a mandate (v0.4 §15.2). Absent: none is deployed, and calls are decided without it. */
  review?: (input: SemanticReviewInput) => SemanticReviewVerdict | Promise<SemanticReviewVerdict>;
  /** `false`: the reviewer does not enforce yet. Default true. */
  reviewEnforces?: boolean;
}

/** One call the v0.4 test verifier decided, in v0.4's names (§15.8). */
export interface LimitsTestDecision {
  /** The tool's key, as the call named it. */
  tool: string;
  decision: VerifyOutcome['decision'];
  reason?: string;
  /** The URN the answer carried as `decisionEvent`. */
  decisionEvent: string;
  /** The mandate the decision was taken on, by its URN; none when the policy alone decided it. */
  mandate?: string;
  /** The digest of the definition the call named. */
  toolDigest?: string;
}

/** One outcome reported to the v0.4 test verifier. */
export interface LimitsTestOutcome {
  decisionEvent: string;
  outcome: 'completed' | 'failed';
  /** A failure's code as the agent sent it (v0.4 §15.8.1): `tool_error`, `tool_timeout` or `tool_refused`. */
  error?: string;
}

/** The person a test grants a mandate as, when it names none. */
export const TEST_GRANTOR = 'did:web:humanos.test:user:grantor';

/**
 * An in-process verifier for an agent under a v0.4 policy: limits per tool (v0.4 §15). It runs the protocol's own
 * decision (`verifyLimitsCall`): the proof over the tool's key, its inputs and the digest of its
 * definition; the policy's rules; a mandate with its own rules, signed and loaded as a platform would; the reviewer.
 * So what an agent is refused here, with which code, is what a conforming platform refuses.
 *
 * `grant` issues a mandate as a person would have accepted it, from the limits as a request writes them (each rule
 * its conditions: `toolLimits`), and returns it for the guard's `mandates` source.
 */
export function createLimitsTestVerifier(opts: LimitsTestVerifierOptions): {
  verifier: GuardVerifier;
  grant: (limits: MandateLimitsRequest, grantor?: string) => ViaMandateCredential;
  decisions: LimitsTestDecision[];
  outcomes: LimitsTestOutcome[];
} {
  const VERIFIER = 'did:web:verifier.test';
  const stamp = generateEd25519Key();
  const signer = { privateKey: stamp.privateKey, verificationMethod: 'did:web:humanos.test#key-1' };
  const bound: BoundKey = { did: opts.agentDid, cnf: { jwk: opts.agentKey.publicJwk }, assurance: 'device', binding: 'self', verifiedAt: Date.now() };
  const version = { content: opts.policy, policyDigest: policyDigest(opts.policy as never) };
  // A tool the policy knows by name only (v0.4 §13.0) has its name for a definition, and nothing else.
  const definition = (tool: string) => opts.definitions[tool] ?? (opts.policy.tools[tool]?.nameOnly ? { name: parseToolKey(tool)?.name ?? tool } : null);
  const mandates = new Map<string, ViaMandateCredential>();
  const nonces = new Set<string>();
  const decisions: LimitsTestDecision[] = [];
  const outcomes: LimitsTestOutcome[] = [];

  const verifier: GuardVerifier = {
    challenge: () => {
      const nonce = randomUUID();
      nonces.add(nonce);
      // §15.11 — the challenge carries its end, `exp`, and no `ttl`.
      const iat = Math.floor(Date.now() / 1000);
      return { nonce, aud: VERIFIER, iat, exp: iat + 60, policy: opts.policy.$id };
    },
    verify: async (input) => {
      const { agentDid, tool, params, pop, toolDigest, mandate, policy } = input;
      if (!pop) throw new Error(NO_POP);
      const result = await verifyLimitsCall(
        { agentDid, pop, tool, params, toolDigest: toolDigest as string, ...(mandate ? { mandate } : { policy }) },
        {
          verifier: { did: VERIFIER },
          // §15.5 — the people a test grants as are members.
          isMember: () => true,
          resolvePublicKey: () => stamp.publicKey,
          candidates: [bound],
          policy: version,
          validateNonce: (nonce) => (nonces.delete(nonce) ? 'ok' : 'nonce_invalid'),
          toolDefinition: definition,
          loadMandate: (id) => {
            const mandate = mandates.get(id);
            return mandate ? { mandate, record: { status: 'ACTIVE' }, candidates: [bound] } : null;
          },
          ...(opts.review ? { review: opts.review } : {}),
          ...(opts.reviewEnforces !== undefined ? { reviewEnforces: opts.reviewEnforces } : {}),
        },
      );
      const decisionEvent = `urn:via:event:${randomUUID()}`;
      decisions.push({
        tool,
        decision: result.decision,
        ...(result.reason ? { reason: result.reason } : {}),
        decisionEvent,
        ...(result.credentialId ? { mandate: result.credentialId } : {}),
        ...(toolDigest !== undefined ? { toolDigest } : {}),
      });
      const { decision, reason, evaluations, policyDigest: digest, unset, consent, approvers, input: undeclared, detail, review, context, toolUnproven } = result;
      return {
        decision,
        evaluations,
        decisionEvent,
        policyDigest: digest,
        ...(reason ? { reason } : {}),
        ...(unset ? { unset } : {}),
        ...(result.tool ? { tool: result.tool } : {}),
        ...(consent ? { consent } : {}),
        ...(approvers !== undefined ? { approvers } : {}),
        ...(undeclared ? { input: undeclared } : {}),
        ...(detail ? { detail } : {}),
        ...(review ? { review } : {}),
        ...(context ? { context } : {}),
        ...(toolUnproven ? { toolUnproven } : {}),
      };
    },
    reportOutcome: async (input) => {
      const { decisionEvent, outcome, error, pop, mandate, policy } = input;
      if (!pop) throw new Error(NO_POP);
      // §15.3 — a report names no tool: its proof is over `{ mandate | policy, action, params, noTool: true }`. One
      // signed without the fourth member does not match, and is refused.
      const proof = await verifyAgentBinding(
        {
          authorizedAgents: [bound],
          pop,
          verifier: VERIFIER,
          ...(mandate ? { mandateId: mandate } : { policy }),
          action: 'report_outcome',
          params: limitsOutcomeParams(decisionEvent, outcome, error),
          noTool: true,
        },
        { validateNonce: (nonce) => (nonces.delete(nonce) ? 'ok' : 'nonce_invalid') },
      );
      if (!proof.ok) return { rejected: proof.reason ?? 'pop_invalid' };
      if (!decisions.some((d) => d.decisionEvent === decisionEvent)) return { rejected: 'decision_not_found' };
      outcomes.push({ decisionEvent, outcome, ...(error ? { error } : {}) });
      return { recorded: {} };
    },
  };

  // As a platform does (v0.4 §15.4): the request's rules are conditions, and what runs is generated from them here.
  const grant = (request: MandateLimitsRequest, grantor: string = TEST_GRANTOR): ViaMandateCredential => {
    const limits = limitsFromRequest(request, { definition });
    const mandate = stampMandate(
      buildLimitsMandate(
        { subjectOrg: VERIFIER, grantor, authorizedDIDs: [VERIFIER], authorizedAgents: [bound], limits, review: { verdict: 'unavailable' }, validFrom: new Date(Date.now() - 1000).toISOString() },
        { definition },
      ),
      signer,
    );
    mandates.set(mandate.id, mandate);
    return mandate;
  };

  return { verifier, grant, decisions, outcomes };
}
