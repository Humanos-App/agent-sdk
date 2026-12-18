/**
 * What an agent reads when the guard keeps a call: the governing proxy, the in-process connection wrapper and every
 * framework adapter answer a refused call with the same words, so a model meets one refusal whichever of them stood
 * in front of the tool.
 *
 * A refusal is two things: why the call was kept, in plain words (`defaultPlainReason`), and what the agent does
 * next (`nextStep`). Under a v0.4 policy the verifier answers one code per cause (v0.4 §15.8), so the next step is
 * the code's: "lower the amount and call again" is not "this tool is off".
 */
import type { Evaluation, MandateRequestHint, VerifyOutcome } from '../types.js';

export interface Refused {
  reason?: string;
  /** With `mandate_required`: what to ask a person for. */
  request?: MandateRequestHint;
  /** The mandate the call presented, when it presented one. */
  mandateId?: string;
  /** Each rule that ran: with `rule_failed`, the ones that did not pass are named. */
  evaluations?: Evaluation[];
  /** The verifier's answer: what its code names (`input`, `detail`, `consent`, `approvers`). */
  outcome?: Pick<VerifyOutcome, 'tool' | 'consent' | 'approvers' | 'input' | 'detail'>;
}

/**
 * v0.4 §15.8 — the codes a verifier answers under a v0.4 policy, each with why the call was kept and the agent's
 * next step. `policy_denied` is not among them: it named who refused, not what failed.
 */
export const LIMITS_REFUSALS: Record<string, { why: string; next: string }> = {
  tool_not_covered: {
    why: 'the organization’s policy does not name this tool, and nothing the agent holds covers it',
    next: 'Do not retry. A member of the organization must add the tool to the policy; where the policy’s default is `mandate` (get_policy), a person’s mandate that lists this tool opens it.',
  },
  tool_denied: {
    why: 'this tool is switched off by the organization',
    next: 'Do not retry, and do not ask a person to approve it: no mandate opens a tool the organization denies.',
  },
  tool_changed: {
    why: 'the tool’s definition is not the one the organization approved',
    next: 'The definition was already fetched again where it could be, and it is still not the approved one. Do not retry: a member of the organization must review the tool as it is now, or, for a tool under a mandate, the person must approve it again.',
  },
  param_undeclared: {
    why: 'the call carries an input the tool does not declare',
    next: 'Call again with only the inputs the tool’s schema declares.',
  },
  rule_failed: {
    why: 'a limit on this call’s inputs did not hold',
    next: 'Do not retry the same call. Call again only with inputs inside the limit.',
  },
  agent_assurance_insufficient: {
    why: 'this agent’s key is not held securely enough for this call, or the evidence for how it is held is no longer fresh',
    next: 'Do not retry. The agent’s operator must attest the key again, or register a key held more securely.',
  },
  accreditation_insufficient: {
    why: 'the organization that operates this agent is not accredited to the level this call needs',
    next: 'Do not retry. Only the organization can raise its accreditation.',
  },
  agent_not_allowed: {
    why: 'this agent is not one the organization allows for this call',
    next: 'Do not retry. A member of the organization decides which agents may make it.',
  },
  route_required: {
    why: 'this tool is one Humanos calls itself, and it was asked for directly',
    next: 'Call it through Humanos: use the tool as the Humanos connector offers it, not the provider’s own.',
  },
  policy_outdated: {
    why: 'the organization’s policy is still written for an earlier version of the protocol',
    next: 'Do not retry. An owner of the organization must publish the policy again.',
  },
  mandate_required: {
    why: 'it needs a person’s permission, and none covers it',
    next: 'Ask the person for a mandate that covers it (requestMandate), then call again.',
  },
  grantor_not_allowed: {
    why: 'the mandate presented was granted by someone the organization does not allow to approve this tool',
    next: 'Do not retry with that mandate. Ask someone who may approve it.',
  },
  one_call_required: {
    why: 'this tool needs a person’s approval for each call, and the mandate presented is good for more than one',
    next: 'Ask the person to approve this exact call (requestMandate with `call`: the tool and the inputs as they will be sent), then call again.',
  },
  credential_expired: {
    why: 'the mandate presented has passed its end date',
    next: 'Do not retry with it. Ask the person for a new mandate.',
  },
  consent_invalid: {
    why: 'the mandate presented is not one an agent can act under',
    next: 'Do not retry with it. Ask the person for a mandate made for this agent, one that lists the tool.',
  },
  semantic_denied: {
    why: 'the reviewer found this call outside what the person approved in words, or could not settle whether it is inside',
    next: 'Do not retry the same call. If the person wants it done, ask them for a mandate whose description covers it.',
  },
  reviewer_unavailable: {
    why: 'this tool needs the reviewer’s agreement and none could be had',
    next: 'Nothing is wrong with the call’s limits. Try once more later; if it is refused again, tell the person and stop.',
  },
};

/** Plain-language "why blocked" for the model to relay to the user. */
export function defaultPlainReason(r?: string): string {
  if (!r) return 'blocked by policy';
  if (r.startsWith('execution_params_invalid:unmanifested_tool')) return 'this action is not one the connector is allowed to take';
  if (r.startsWith('execution_params_invalid')) return 'the request was not valid';
  return (
    LIMITS_REFUSALS[r]?.why ??
    ({
      exposure_cap_exceeded: 'it would exceed the daily budget',
      credential_revoked: 'the connector’s permission has been switched off',
      // v0.3 actor gates
      actor_suspended: 'the connector is SUSPENDED — ask the operator to resume it on the dashboard',
      actor_retired: 'the connector has been retired',
      agent_key_revoked: 'the connector’s key has been revoked',
      actor_snapshot_stale: 'the connector’s identity record is stale and was refused',
      required_param_missing: 'a value a rule needs to check was left out',
      // v0.3 §21 — the organization's policy. A v0.4 policy never answers `policy_denied` (§15.8); a v0.3 answer is
      // still read.
      policy_denied: 'the organization’s policy does not allow it',
      stepup_required: 'it needs an approval nobody is named to give',
      // v0.3 §20 — the reviewer sent the call back to the person. v0.4 answers `semantic_denied` and asks nobody again.
      semantic_review: 'it is outside what the person approved in words, and the person is being asked again',
      // v0.3 delegation
      tool_not_delegated: 'this action was not delegated to this sub-agent',
      parent_not_active: 'the delegating parent’s permission is no longer active',
      // The guard's own: every challenge had ended before a proof could be sent (v0.4 §15.11).
      nonce_expired: 'the verifier’s challenge had already ended when it arrived, so nothing was sent',
    })[r] ??
    `blocked (${r})`
  );
}

/** The rules that did not pass, as the answer carries them: a v0.4 rule by its expression, a v0.3 one by its name. */
function failedRules(evaluations: Evaluation[] | undefined): string[] {
  const out: string[] = [];
  for (const e of evaluations ?? []) {
    if ('expression' in e) {
      if (e.passed === false) out.push(`${e.expression} (in the ${e.in === 'app' ? 'app’s rules' : e.in})`);
    } else if (e.result === 'fail' || e.result === 'error') out.push(e.rule);
  }
  return out;
}

/** Who may approve a tool, in words: the tool's `consent`, or its `approvers` (v0.4 §15.5.3). */
function whoMayApprove(from: { consent?: 'session' | 'person'; approvers?: string[] } | undefined): string | undefined {
  if (!from) return undefined;
  if (from.consent) return 'the person this agent is working for';
  if (from.approvers === undefined) return undefined;
  return from.approvers.length ? `one of ${from.approvers.join(', ')}` : 'nobody yet: an owner must first name who approves this tool in the policy';
}

/**
 * What the agent does next, for the code the verifier answered (v0.4 §15.8) and what the answer names beside it.
 * Any other code, v0.3's among them, is not retried.
 */
export function nextStep(refused: Refused): string {
  const { reason, outcome } = refused;
  const known = reason ? LIMITS_REFUSALS[reason] : undefined;
  if (!known) return 'Do not retry.';
  if (reason === 'rule_failed') {
    const failed = failedRules(refused.evaluations);
    return failed.length ? `The limit that did not hold: ${failed.join('; ')}. ${known.next}` : `The answer’s evaluations name the expression that failed. ${known.next}`;
  }
  if (reason === 'param_undeclared' && outcome?.input) return `The input is ${JSON.stringify(outcome.input)}: leave it out. ${known.next}`;
  if (reason === 'grantor_not_allowed' || reason === 'one_call_required' || reason === 'mandate_required') {
    const named = outcome?.consent || outcome?.approvers !== undefined ? outcome : undefined;
    const who = whoMayApprove(named ?? (refused.request?.kind === 'limits' ? refused.request : undefined));
    return who ? `${known.next} Who may approve it: ${who}.` : known.next;
  }
  return known.next;
}

/** The text of the refusal: which mandate is missing and where to get it, or the plain reason and the next step. */
export function refusalText(tool: { name: string; service: string }, refused: Refused, plainReason: (reason?: string) => string = defaultPlainReason): string {
  if (refused.reason !== 'mandate_required') {
    const detail = refused.outcome?.detail ? ` (${refused.outcome.detail})` : '';
    return `Blocked by VIA: ${plainReason(refused.reason)}${detail}. Nothing was sent to ${tool.service}. ${nextStep(refused)}`;
  }
  const { request } = refused;
  const head = `${refused.mandateId ? 'The mandate this agent holds does not cover' : 'No mandate covers'} ${tool.name} (${tool.service}). Nothing was sent to ${tool.service}. `;
  if (request?.kind === 'limits') {
    // v0.4 §15.5.3 — the refusal named the tool and whose approval it asks.
    const who = whoMayApprove(request);
    return (
      head +
      `The organization’s policy leaves ${request.tool} to a person’s approval` +
      (who ? `: ${who}. ` : '. ') +
      `Ask for a mandate that lists ${request.tool} (requestMandate), then call again.`
    );
  }
  return (
    head +
    (request?.kind === 'guardrail'
      ? `The organization's policy needs a person's mandate under ${request.actionIds.join(' or ')} for it: ask the person for one (its limits: get_action).`
      : request?.kind === 'authorization'
        ? `The organization's policy needs a person's authorization for it, and names no control: ask the person to authorize this one call.`
        : `The organization's policy leaves it to a person's mandate: the person accepts one on a control made for ${tool.service}.`)
  );
}

/** The party a call goes to (v0.3 §16.16): a remote server's `https` origin; none for a local one, so no call proof. */
export function audienceOf(origin: string | undefined): { audience?: string } {
  return origin?.startsWith('https://') ? { audience: origin } : {};
}
