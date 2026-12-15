/**
 * `@humanos-ai/agent-sdk/testing` — an in-process verifier for testing an agent without a platform.
 *
 * It answers the guard's three calls the way the Humanos connector does, where an agent can tell
 * the difference: a nonce per call, the PoP checked against the agent's key and the hash of THIS
 * call's params over the authority it names (the mandate, or the policy), the organization's
 * policy deciding first when you give one, the action's CEL rules evaluated for a call the mandate
 * decides, and each outcome recorded against its decision. It keeps no chain and signs nothing —
 * decisions and outcomes are plain records for assertions.
 *
 * A separate entry point on purpose: rule evaluation is platform machinery and stays out of the
 * main barrel; here it is the thing a builder tests their proposed rules with.
 */
import { randomUUID } from 'node:crypto';
import { actionHash, decodePoP, evaluateRules, jwkThumbprint, policyActionHash, validateCelExpression, verifyPoPSignature } from './sdk.js';
import type { ActionRule, ViaMandateCredential } from './sdk.js';
import { outcomeParams } from './events.js';
import type { ViaAgentKey } from './key-provider.js';
import type { CallAuthority, CompiledLike, GuardVerifier, VerifyOutcome } from './types.js';

export { evaluateRules, validateCelExpression };

export type TestRule = Pick<ActionRule, 'name' | 'expression'> & Partial<Pick<ActionRule, 'description' | 'appliesTo' | 'requires'>>;

/** A tool's access in the test policy (v0.3 §21.1): allowed, not allowed, or left to the mandate. */
export type TestAccess = 'allow' | 'deny' | 'mandate';

/** The policy the test verifier names in each challenge. */
export const TEST_POLICY = 'urn:via:policy:test';

/** The connector's refusal of a call with no PoP from an agent that holds its own key. */
const NO_POP =
  'no `pop`: an agent holding its own key must present a proof-of-possession; only a credential that registered a custodial agent (v0.3 §16.14) may omit it';

export interface TestVerifierOptions {
  /** The action's rules, as proposed. */
  rules: TestRule[];
  /** The limits the person set, plain values (`{ credit_limit: 50 }`). */
  userParams: Record<string, unknown>;
  /** The values the action version fixes itself, read as `constants.<name>` (v0.3 §0.6.1), plain values. */
  constants?: Record<string, unknown>;
  /**
   * The agent's key — PoPs are checked against it. Absent: Humanos holds the agent's key (v0.3 §16.14), so calls come
   * with no PoP, as the connector takes them under the agent key; a call with one is `pop_invalid`.
   */
  agentKey?: Pick<ViaAgentKey, 'publicJwk'>;
  /**
   * The organization's policy, deciding first (v0.3 §21.3): each tool's access, and `default` (allow) for a tool it
   * names nothing for. Absent, every tool is the mandate's, as with no policy.
   */
  policy?: { tools?: Record<string, TestAccess>; default?: 'allow' | 'deny' };
}

export interface TestDecision {
  tool: string;
  decision: VerifyOutcome['decision'];
  reason?: string;
  eventId?: string;
  /** The mandate the call presented; none when it bound the policy. */
  mandateId?: string;
}

export interface TestOutcome {
  decisionEventId: string;
  outcome: 'completed' | 'failed';
  error?: string;
}

export function createTestVerifier(opts: TestVerifierOptions): {
  mandate: ViaMandateCredential;
  compiled: CompiledLike;
  verifier: GuardVerifier;
  decisions: TestDecision[];
  outcomes: TestOutcome[];
} {
  const mandate = {
    id: `urn:uuid:${randomUUID()}`,
    credentialSubject: {
      mandate: { userParams: Object.fromEntries(Object.entries(opts.userParams).map(([k, v]) => [k, { value: v, description: k }])) },
    },
  } as unknown as ViaMandateCredential;
  const agentKey = opts.agentKey;
  const jkt = agentKey && jwkThumbprint(agentKey.publicJwk);
  const nonces = new Set<string>();
  const decisions: TestDecision[] = [];
  const outcomes: TestOutcome[] = [];

  /**
   * One generic reason, as a verifier gives: which check failed is not the caller's business. With no PoP the connector
   * refuses the request outright unless Humanos holds the key, and so does this verifier: it throws.
   */
  async function popOk(pop: string | undefined, authority: CallAuthority, action: string, params: Record<string, unknown>): Promise<boolean> {
    if (!pop) {
      if (agentKey) throw new Error(NO_POP);
      return true;
    }
    if (!agentKey) return false;
    const d = decodePoP(pop);
    if (!d.ok) return false;
    const p = d.payload as { nonce?: string; action_hash?: string; cnf?: { jkt?: string } };
    if (p.cnf?.jkt !== jkt || !(await verifyPoPSignature(pop, agentKey.publicJwk))) return false;
    if (!p.nonce || !nonces.delete(p.nonce)) return false;
    if (authority.mandateId) return authority.mandateId === mandate.id && p.action_hash === actionHash(mandate.id, action, params);
    return authority.policy === TEST_POLICY && p.action_hash === policyActionHash(TEST_POLICY, action, params);
  }

  /** The tool's access, and whether the policy's default gave it. */
  const accessOf = (tool: string): { access: TestAccess; unset?: true } => {
    if (!opts.policy) return { access: 'mandate' };
    const set = opts.policy.tools?.[tool];
    return set ? { access: set } : { access: opts.policy.default ?? 'allow', unset: true };
  };

  const record = (tool: string, mandateId: string | undefined, o: VerifyOutcome): VerifyOutcome => {
    decisions.push({
      tool,
      decision: o.decision,
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.decisionEventId ? { eventId: o.decisionEventId } : {}),
      ...(mandateId ? { mandateId } : {}),
    });
    return o;
  };
  const eventId = () => `urn:uuid:${randomUUID()}`;

  const verifier: GuardVerifier = {
    challenge: () => {
      const nonce = randomUUID();
      nonces.add(nonce);
      return { nonce, aud: 'did:web:verifier.test', ttl: 60, iat: Math.floor(Date.now() / 1000), ...(opts.policy ? { policy: TEST_POLICY } : {}), specVersion: '0.3' };
    },
    // This double decides the v0.3 way (rules of an action), and says so: the guard writes a call for it that way.
    policyVersion: () => '0.3',
    verify: async ({ tool, params, pop, ...authority }) => {
      const answer = (o: Omit<VerifyOutcome, 'decisionEventId'>) => record(tool, authority.mandateId, { ...o, decisionEventId: eventId() });
      if (!(await popOk(pop, authority, tool, params))) return answer({ decision: 'deny', reason: 'pop_invalid', evaluations: [] });
      const { access, unset } = accessOf(tool);
      const byDefault = unset ? { unset } : {};
      // A mandate presented for a tool the policy does not leave to one is ignored (v0.3 §21.3).
      if (access === 'allow') return answer({ decision: 'allow', evaluations: [], enforcement: unset ? 'none' : 'policy', ...byDefault });
      if (access === 'deny') return answer({ decision: 'deny', reason: 'policy_denied', evaluations: [], enforcement: 'policy', ...byDefault });
      if (!authority.mandateId) return answer({ decision: 'deny', reason: 'mandate_required', evaluations: [], enforcement: 'policy' });
      const { decision, evaluations } = evaluateRules(opts.rules as ActionRule[], {
        userParams: opts.userParams,
        ...(opts.constants ? { constants: opts.constants } : {}),
        executionParams: params,
      });
      if (decision === 'deny') return answer({ decision: 'deny', reason: 'rule_failed', evaluations, enforcement: 'rules' });
      return answer({ decision: 'allow', evaluations, enforcement: 'rules' });
    },
    reportOutcome: async ({ decisionEventId, outcome, error, pop, ...authority }) => {
      if (!(await popOk(pop, authority, 'report_outcome', outcomeParams(decisionEventId, outcome, error)))) return { rejected: 'pop_invalid' };
      outcomes.push({ decisionEventId, outcome, ...(error ? { error } : {}) });
      return { recorded: {} };
    },
  };

  return {
    mandate,
    compiled: { actionVersion: { rules: opts.rules.map((r) => ({ conditions: [], ...r })) as ActionRule[] } },
    verifier,
    decisions,
    outcomes,
  };
}

// ── v0.4 §15: limits per tool ────────────────────────────────────────────────

import {
  buildLimitsMandate,
  generateEd25519Key,
  limitsFromRequest,
  parseToolKey,
  policyDigest,
  stampMandate,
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
  /** Each tool's definition on record, by its key in the policy (`server/name`). */
  definitions: Record<string, ToolDefinition>;
  /** The agent's key: every call's proof is checked against it. */
  agentKey: Pick<ViaAgentKey, 'publicJwk'>;
  agentDid: string;
  /** The reviewer over a call under a mandate (v0.4 §15.2). Absent: none is deployed, and calls are decided without it. */
  review?: (input: SemanticReviewInput) => SemanticReviewVerdict | Promise<SemanticReviewVerdict>;
  /** `false`: the reviewer does not enforce yet. Default true. */
  reviewEnforces?: boolean;
}

/** The person a test grants a mandate as, when it names none. */
export const TEST_GRANTOR = 'did:web:humanos.test:user:grantor';

/**
 * An in-process verifier for an agent under a v0.4 policy: limits per tool (v0.4 §15). Unlike `createTestVerifier` it
 * runs the protocol's own decision (`verifyLimitsCall`): the proof over the tool's key, its inputs and the hash of its
 * definition; the policy's rules; a mandate with its own rules, signed and loaded as a platform would; the reviewer.
 * So what an agent is refused here, with which code, is what a conforming platform refuses.
 *
 * `grant` issues a mandate as a person would have accepted it, from the limits as a request writes them (each rule
 * its conditions: `toolLimits`), and returns it for the guard's `mandates` source.
 */
export function createLimitsTestVerifier(opts: LimitsTestVerifierOptions): {
  verifier: GuardVerifier;
  grant: (limits: MandateLimitsRequest, grantor?: string) => ViaMandateCredential;
  decisions: TestDecision[];
  outcomes: TestOutcome[];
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
  const decisions: TestDecision[] = [];
  const outcomes: TestOutcome[] = [];

  const verifier: GuardVerifier = {
    challenge: () => {
      const nonce = randomUUID();
      nonces.add(nonce);
      return { nonce, aud: VERIFIER, ttl: 60, iat: Math.floor(Date.now() / 1000), policy: opts.policy.$id };
    },
    verify: async ({ agentDid, tool, params, pop, toolHash, mandateId, policy }) => {
      if (!pop) throw new Error(NO_POP);
      const result = await verifyLimitsCall(
        { agentDid, pop, tool, params, toolHash: toolHash as string, ...(mandateId ? { mandateId } : { policy }) },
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
      const decisionEventId = `urn:uuid:${randomUUID()}`;
      decisions.push({ tool, decision: result.decision, ...(result.reason ? { reason: result.reason } : {}), eventId: decisionEventId, ...(result.credentialId ? { mandateId: result.credentialId } : {}) });
      const { decision, reason, evaluations, policyDigest: digest, unset, consent, approvers, input, detail, reviewed, context } = result;
      return {
        decision,
        evaluations,
        decisionEventId,
        policyDigest: digest,
        ...(reason ? { reason } : {}),
        ...(unset ? { unset } : {}),
        ...(result.tool ? { tool: result.tool } : {}),
        ...(consent ? { consent } : {}),
        ...(approvers !== undefined ? { approvers } : {}),
        ...(input ? { input } : {}),
        ...(detail ? { detail } : {}),
        ...(reviewed ? { reviewed } : {}),
        ...(context ? { context } : {}),
      };
    },
    reportOutcome: async ({ decisionEventId, outcome, error }) => {
      if (!decisions.some((d) => d.eventId === decisionEventId)) return { rejected: 'decision_not_found' };
      outcomes.push({ decisionEventId, outcome, ...(error ? { error } : {}) });
      return { recorded: {} };
    },
  };

  // As a platform does (v0.4 §15.4): the request's rules are conditions, and what runs is generated from them here.
  const grant = (request: MandateLimitsRequest, grantor: string = TEST_GRANTOR): ViaMandateCredential => {
    const limits = limitsFromRequest(request, { definition });
    const mandate = stampMandate(
      buildLimitsMandate(
        { subjectOrg: VERIFIER, grantor, authorizedDIDs: [VERIFIER], authorizedAgents: [bound], limits, reviewed: 'unavailable', validFrom: new Date(Date.now() - 1000).toISOString() },
        { definition },
      ),
      signer,
    );
    mandates.set(mandate.id, mandate);
    return mandate;
  };

  return { verifier, grant, decisions, outcomes };
}
