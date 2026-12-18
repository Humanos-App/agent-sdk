import { actionHash, evaluateRules, jwkThumbprint, limitsActionHash, limitsOutcomeActionHash, limitsOutcomeParams, nameOnlyDigest, policyActionHash, toolDefinitionDigest, unwrapUserParamValues } from './sdk.js';
import type { ViaMandateCredential } from './sdk.js';
import { buildDelegatedPoP, type ViaAgentKey } from './key-provider.js';
import { failureReason, outcomeParams, type ActionFailedReason, type AgentOutcomeKind } from './events.js';
import type { CallAuthority, ChallengeGrant, CompiledLike, Evaluation, GuardTool, GuardVerifier, MandateRequestHint, VerifyOutcome } from './types.js';

export type { GuardVerifier, VerifyOutcome } from './types.js';

export class ViaDeniedError extends Error {
  constructor(
    public readonly reason: string | undefined,
    public readonly evaluations: Evaluation[],
    /** v0.3 §21.3 — with `mandate_required`: the actions a mandate must be under, any one of them. */
    public readonly under?: { id: string }[],
    /** The mandate the call presented; none when the policy alone decided it. */
    public readonly mandateId?: string,
    /** With `mandate_required`: what to ask a person for (`requestMandate`). */
    public readonly request?: MandateRequestHint,
    /** The verifier's answer: what its code names beside the reason (`input`, `detail`, `consent`, `approvers`). */
    public readonly outcome?: VerifyOutcome,
  ) {
    super(`via: tool call denied (${reason ?? 'unknown'})`);
    this.name = 'ViaDeniedError';
  }
}

export interface GuardCallOutcome<T = unknown> {
  decision: 'allow' | 'deny';
  reason?: string;
  evaluations: Evaluation[];
  /** Present when the tool ran (allow, or deny under `observe`). */
  result?: T;
  /** True when a deny was recorded but the tool executed anyway (`observe` mode, R5b). */
  observed?: boolean;
  /** On a `mandate_required` deny: the actions a mandate must be under, any one of them (v0.3 §21.3). */
  under?: { id: string }[];
  /** The mandate the call presented; none when the policy alone decided it. */
  mandateId?: string;
  /** On a `mandate_required` deny: what to ask a person for (`requestMandate`). */
  request?: MandateRequestHint;
}

/**
 * A call decided and not yet run: what a framework that decides in one hook and reports in another holds between
 * the two (`ViaGuard.check`, then `ViaGuard.settle`).
 */
export interface GuardCheck {
  decision: 'allow' | 'deny';
  /** True when the tool may run: an allow, or a deny under `observe`. */
  proceed: boolean;
  reason?: string;
  evaluations: Evaluation[];
  /** On a deny that `observe` lets through. */
  observed?: boolean;
  /** On a `mandate_required` deny: the actions a mandate must be under, any one of them (v0.3 §21.3). */
  under?: { id: string }[];
  /** The mandate the call presented; none when the policy alone decided it. */
  mandateId?: string;
  /** On a `mandate_required` deny: what to ask a person for (`requestMandate`). */
  request?: MandateRequestHint;
  /** The decision `settle` reports against. Plain data, so a hook in another process can keep it and settle there. */
  decisionId?: string;
  /** The verifier's answer: with an `audience`, an allow carries the call proof (`outcome.callProof`). */
  outcome: VerifyOutcome;
}

/** The mandate one call presents, with its pinned action for the advisory pre-flight. */
export interface CallMandate {
  mandate: ViaMandateCredential;
  compiled?: CompiledLike;
}

/**
 * Which mandate each call presents (v0.3 §21.3): one only for a tool the organization's policy leaves to a person's
 * mandate, none for any other. `policyMandates` reads both from the Humanos connector.
 */
export interface MandateSource {
  /**
   * The mandate this call presents, or none. With `retry`, the verifier has just refused the call `mandate_required`:
   * read again what the choice rests on, and choose a mandate other than `refused` (the one the call presented),
   * preferring one under `under` when the refusal named it.
   */
  mandateFor(
    /** `key`: the tool as a v0.4 policy names it (`server/name`), when the guard was given its tools. */
    call: { tool: string; params: Record<string, unknown>; key?: string },
    retry?: { refused?: string; under?: { id: string }[] },
  ): CallMandate | undefined | Promise<CallMandate | undefined>;
  /** What a person must grant for the tool when the policy leaves it to a mandate, as the source last read it. */
  requestFor?(tool: string): MandateRequestHint | undefined | Promise<MandateRequestHint | undefined>;
}

export interface GuardOptions {
  /**
   * The agent's key PROVIDER — signing is delegated through it, so a KMS/enclave key works unchanged. Absent when
   * Humanos holds the agent's key (`registerAgent(client, humanosHoldsKey)`, v0.3 §16.14): each call goes with no
   * proof, and Humanos signs for the agent under the agent key the verifier's client holds. An agent that holds its
   * own key and leaves it out is refused by the verifier.
   */
  agentKey?: ViaAgentKey;
  /** The agent the calls are for, named on every call (v0.3 §21.4). */
  agentDid: string;
  verifier: GuardVerifier;
  /**
   * Which mandate each call presents. With neither this nor `mandate`, every call is decided on the organization's
   * policy alone, and a tool it leaves to a person is refused `mandate_required`.
   */
  mandates?: MandateSource;
  /**
   * A mandate every call presents: for a verifier with no policy (the mini-platform, `createTestVerifier` without
   * one). A verifier deciding on a policy ignores it for a tool the policy does not leave to a mandate (v0.3 §21.3).
   */
  mandate?: ViaMandateCredential;
  /** `mandate`'s pinned action, for the advisory pre-flight. */
  compiled?: CompiledLike;
  /**
   * R5b — `observe`: the full pipeline runs (challenge, PoP, verify, signed decision
   * event) but the tool executes regardless; the record is real, the block is not.
   * `enforce`: a deny refuses the call. Phase A of the ramp (G4) runs `observe`.
   */
  mode?: 'observe' | 'enforce';
  /**
   * v0.4 §15.3 — the agent's tools, by the name a call uses: each one's key in the policy (`server/name`) and its
   * definition as the agent holds it. Under a v0.4 policy every call names the definition it was made from, so a
   * tool this does not know is refused `tool_changed`. A tool given with no definition is known by name only, as a
   * host's hook knows it (§13.0). Not read under a v0.3 policy.
   */
  tools?: (tool: string) => GuardTool | undefined | Promise<GuardTool | undefined>;
  now?: () => Date;
}

/** What the guard hands a tool when it runs it: the decision the call runs under. */
export interface GuardCallContext {
  /** The verifier's answer for THIS call — an `allow`, or the `deny` a tool runs past under `observe`. */
  outcome: VerifyOutcome;
  /** The mandate the call presented; none when the policy alone decided it. */
  mandateId?: string;
}

type ToolFn = (args: Record<string, unknown>, ctx: GuardCallContext) => unknown | Promise<unknown>;

/** Fetches a tool's definition again from where the caller gets its tools; nothing when it has nowhere to ask. */
export type RefetchTool = () => GuardTool | undefined | Promise<GuardTool | undefined>;

/** What `check` and `call` take beside the tool and its inputs. */
export interface GuardCallOptions {
  /** The party the call goes to (v0.3 §16.16): with it, an `allow` carries the call proof. */
  audience?: string;
  /** The tool as a v0.4 policy names it and its definition as the caller holds it, in place of the guard's own `tools`. */
  named?: GuardTool;
  /**
   * v0.4 §15.7.2 — how to fetch the tool's definition again, from its server's list or the caller's own source. Asked
   * once, when the verifier refuses the call `tool_changed`: the call is then presented once more from the new
   * definition. Without it, and with `named`, the refusal stands: a caller handed only a name has nothing to fetch.
   */
  refetch?: RefetchTool;
}

/** One call as it is presented: `named` is replaced when the definition is fetched again (v0.4 §15.7.2). */
interface PresentedCall {
  tool: string;
  args: Record<string, unknown>;
  named?: GuardTool;
  refetch?: RefetchTool;
  /** The definition was fetched again for this call: it is not fetched a second time. */
  refetched?: true;
}

/**
 * v0.4 §15.3 — the digest a call names: its definition's, a name's alone for a tool known by name only (§13.0), and
 * empty for a tool the guard was not given, which the verifier refuses as one that changed.
 */
function digestOf(named: GuardTool | undefined): string {
  if (!named) return '';
  return named.definition ? toolDefinitionDigest(named.definition) : (nameOnlyDigest(named.key) ?? '');
}

/**
 * v0.4 §15.11 — when a challenge's nonce ends, in epoch seconds: its `exp`, or from an older verifier that still
 * sends a life in seconds, `iat + ttl`. Nothing from a verifier that says neither.
 */
export function challengeEnd(ch: Pick<ChallengeGrant, 'exp' | 'ttl' | 'iat'>): number | undefined {
  if (typeof ch.exp === 'number') return ch.exp;
  return typeof ch.ttl === 'number' && typeof ch.iat === 'number' ? ch.iat + ch.ttl : undefined;
}

/**
 * The runtime interceptor (PRD §5.3). Per guarded call, all spec mechanics
 * (§16.11 + §16.6 + §21.3): the mandate the call presents, if any → optional local
 * pre-flight (advisory, never authoritative) → verifier challenge → PoP over
 * `{mandate | policy, action, params, toolDigest}` (A6 binds THIS transaction) → verify, the
 * organization's policy deciding first → execute / refuse. One guard per agent:
 * the mandate is chosen per call.
 */
export class ViaGuard {
  private readonly mode: 'observe' | 'enforce';

  constructor(private readonly opts: GuardOptions) {
    this.mode = opts.mode ?? 'enforce';
    if (opts.mandate && opts.mandates) {
      throw new TypeError('via: a guard presents one fixed `mandate` or chooses one per call from `mandates`, not both');
    }
  }

  /**
   * EXPLICIT style: returns NEW functions with a NEW contract — each call yields
   * the full `GuardCallOutcome` (decision, evaluations, result). Use when the
   * caller wants the decision metadata. Every call site must use the returned
   * map; a reference to the original slips past the guard.
   */
  wrapTools<T extends Record<string, ToolFn>>(impls: T): { [K in keyof T]: (args: Record<string, unknown>) => Promise<GuardCallOutcome> } {
    const wrapped = {} as { [K in keyof T]: (args: Record<string, unknown>) => Promise<GuardCallOutcome> };
    for (const name of Object.keys(impls) as (keyof T)[]) {
      wrapped[name] = (args) => this.call(String(name), args, impls[name]);
    }
    return wrapped;
  }

  /**
   * INTERCEPTION style: guards the tools object IN PLACE and preserves the
   * ORIGINAL call contract — intercepted tools still return the tool's own
   * result (and throw `ViaDeniedError` on an enforced deny), so nothing
   * downstream changes. Every existing reference to the OBJECT is guarded,
   * including ones taken before this call — which closes the silent-bypass
   * hole `wrapTools` leaves open (an un-migrated call site).
   *
   * Known limit: a reference captured to an individual FUNCTION before
   * interception (`const f = tools.book_load`) bypasses it — only the object's
   * properties are replaced. The true fix is guarding at a protocol chokepoint
   * (the MCP `tools/call` handler, or the M3 proxy), where there is exactly one
   * dispatch path and nothing to forget. See docs/guarding-tool-calls.md.
   */
  interceptTools<T extends Record<string, ToolFn>>(tools: T): T {
    for (const name of Object.keys(tools)) {
      const impl = tools[name] as ToolFn;
      (tools as Record<string, ToolFn>)[name] = async (args: Record<string, unknown>) => {
        const out = await this.call(name, args ?? {}, impl);
        return out.result; // transparent: the caller sees exactly what the tool returned
      };
    }
    return tools;
  }

  /** Guard one tool call. Unmanifested tools are still presented (R6) — drift is spec-native denials. */
  /**
   * `opts.audience` — the party the call goes to (v0.3 §16.16): with it, an `allow` carries the call proof, which
   * `impl` finds on `ctx.outcome.callProof` and sends with the call.
   */
  async call<T = unknown>(
    tool: string,
    args: Record<string, unknown>,
    impl: ToolFn,
    opts: GuardCallOptions = {},
  ): Promise<GuardCallOutcome<T>> {
    const checked = await this.check(tool, args, opts);
    if (!checked.proceed) {
      throw new ViaDeniedError(checked.reason, checked.evaluations, checked.under, checked.mandateId, checked.request, checked.outcome);
    }
    const { decision, reason, evaluations, observed, under, mandateId, request } = checked;
    return {
      decision,
      ...(decision === 'deny' ? { reason, observed } : {}),
      evaluations,
      ...(under ? { under } : {}),
      ...(request ? { request } : {}),
      ...(mandateId ? { mandateId } : {}),
      result: await this.execute<T>(args, impl, checked),
    };
  }

  /**
   * The first half of `call`, for a framework that runs the tool itself: the mandate, the pre-flight, verify, and the
   * decision, with nothing run. When `proceed` is true the caller runs the tool and then `settle`s it; when false the
   * tool must not run, and nothing is reported.
   */
  /**
   * `opts.named` — the tool as a v0.4 policy names it and its definition as the caller holds it: what an adapter
   * that knows the tool passes, in place of the guard's own `tools`. `opts.refetch` — how that adapter fetches the
   * definition again when the verifier answers `tool_changed` (v0.4 §15.7.2).
   */
  async check(tool: string, args: Record<string, unknown>, opts: GuardCallOptions = {}): Promise<GuardCheck> {
    const params = { ...args, tool };
    const named = opts.named ?? (await this.opts.tools?.(tool));
    // Where the definition is fetched again: the adapter's way, or for the guard's own tools the source asked again.
    // An adapter that passed `named` and no `refetch` was handed nothing to fetch from.
    const source = this.opts.tools;
    const refetch = opts.refetch ?? (!opts.named && source ? () => source(tool) : undefined);
    const call: PresentedCall = { tool, args, ...(named ? { named } : {}), ...(refetch ? { refetch } : {}) };
    let presented = await this.mandateFor(tool, params, named?.key);

    // Local pre-flight (advisory only, R5/v0.2-new §5.3.1): saves a round-trip on obvious denials
    // in enforce mode; NEVER authoritative and never a substitute for the verifier.
    if (this.mode === 'enforce' && presented?.compiled) {
      const preflight = evaluateRules(presented.compiled.actionVersion.rules.filter((r) => !r.name.startsWith('assurance_floor')), {
        userParams: unwrapUserParamValues(presented.mandate.credentialSubject.mandate.userParams),
        executionParams: params,
      });
      void preflight; // advisory: a real SDK would log/telemetry this; the decision stays with the verifier.
    }

    let outcome = await this.present(call, presented?.mandate.id, opts.audience);
    // The policy may have changed since the source read it, or a person may just have granted a mandate: the source
    // reads again, and the call is presented once more when that changes the mandate it presents.
    if (outcome.decision === 'deny' && outcome.reason === 'mandate_required' && this.opts.mandates) {
      const again = await this.opts.mandates.mandateFor(
        { tool, params, ...(call.named ? { key: call.named.key } : {}) },
        { ...(presented ? { refused: presented.mandate.id } : {}), ...(outcome.under ? { under: outcome.under } : {}) },
      );
      if (again && again.mandate.id !== presented?.mandate.id) {
        presented = again;
        outcome = await this.present(call, again.mandate.id, opts.audience);
      }
    }

    // The decision to report against — the signed event when the verifier returned it, or the
    // id alone when the platform appends the signed event later (outbox).
    const decisionId = outcome.event?.id ?? outcome.decisionEvent ?? outcome.decisionEventId;
    const mandateId = presented?.mandate.id;
    const decided = { evaluations: outcome.evaluations, outcome, ...(mandateId ? { mandateId } : {}), ...(decisionId ? { decisionId } : {}) };
    if (outcome.decision === 'allow') return { decision: 'allow', proceed: true, ...decided };

    const request = outcome.reason === 'mandate_required' ? await this.requestFor(tool, outcome) : undefined;
    return {
      decision: 'deny',
      reason: outcome.reason,
      // R5b: under `observe` the deny is recorded and the tool runs anyway — and its outcome is STILL reported, so
      // the chain honestly shows "denied, executed regardless".
      proceed: this.mode === 'observe',
      ...(this.mode === 'observe' ? { observed: true } : {}),
      ...(outcome.under ? { under: outcome.under } : {}),
      ...(request ? { request } : {}),
      ...decided,
    };
  }

  /**
   * The second half of `call`: report what became of a call `check` let run, `error` when the tool failed. Takes the
   * check itself, or its `decisionId` and `mandateId` kept by a hook that runs in another process.
   *
   * v0.4 §15.8.1 — under a v0.4 policy a failure is reported as a code (`tool_error`, `tool_timeout`,
   * `tool_refused`) and the error's text is not sent at all: `reason` when the caller can tell which, else
   * `failureReason(error)` reads it from the error's shape. A v0.3 verifier is sent the text, as before.
   */
  async settle(checked: Pick<GuardCheck, 'decisionId' | 'mandateId'>, result: { error?: unknown; reason?: ActionFailedReason } = {}): Promise<void> {
    const { error, reason } = result;
    if (error === undefined && reason === undefined) return this.report(checked.decisionId, checked.mandateId, 'completed');
    const said = (error as { message?: unknown } | null)?.message;
    const text = error === undefined ? reason! : typeof said === 'string' ? said : String(error);
    return this.report(checked.decisionId, checked.mandateId, 'failed', { text, reason: reason ?? failureReason(error) });
  }

  /**
   * What to ask a person for: under a v0.4 policy the tool the refusal named and who may grant it; else the controls
   * it named (`under`), else what the source read of the policy.
   */
  private async requestFor(tool: string, refused: Pick<VerifyOutcome, 'under' | 'tool' | 'consent' | 'approvers'>): Promise<MandateRequestHint | undefined> {
    if (refused.tool && refused.consent) return { kind: 'limits', tool: refused.tool, consent: refused.consent };
    if (refused.tool && refused.approvers !== undefined) return { kind: 'limits', tool: refused.tool, approvers: refused.approvers };
    if (refused.under?.length) return { kind: 'guardrail', actionIds: refused.under.map((u) => u.id) };
    return this.opts.mandates?.requestFor?.(tool);
  }

  /** The mandate this call presents: the fixed one, the source's choice, or none. */
  private async mandateFor(tool: string, params: Record<string, unknown>, key?: string): Promise<CallMandate | undefined> {
    const { mandate, compiled, mandates } = this.opts;
    if (mandate) return { mandate, ...(compiled ? { compiled } : {}) };
    return mandates?.mandateFor({ tool, params, ...(key ? { key } : {}) });
  }

  /**
   * Two-phase, second phase: run the tool, then report the outcome — the
   * decision event proved the authorization; ACTION_COMPLETED/FAILED proves
   * what became of it. A tool error is reported as `failed` and RETHROWN
   * (the guard evidences failures, it does not swallow them). A crash between
   * execution and report leaves a decision event with no outcome — the visible
   * gap two-phase exists to expose.
   */
  private async execute<T>(args: Record<string, unknown>, impl: ToolFn, checked: GuardCheck): Promise<T> {
    const { outcome, mandateId } = checked;
    try {
      const result = (await impl(args, { outcome, ...(mandateId ? { mandateId } : {}) })) as T;
      await this.settle(checked);
      return result;
    } catch (e) {
      await this.settle(checked, { error: e });
      throw e;
    }
  }

  /**
   * v0.3 §2.1 — the outcome, under the authority the call was presented with: a fresh challenge, a fresh PoP.
   *
   * Under a v0.4 policy (§15.8) the proof binds `{ decisionEvent, outcome, error? }` over
   * `JCS({ mandate | policy, action: "report_outcome", params, noTool: true })` (§15.3), and a failure's `error` is
   * its code (§15.8.1), never the tool's text. For a verifier that decides the v0.3 way: v0.3's
   * `{ decisionEventId, … }`, v0.3's hash, and the error as the tool gave it.
   */
  private async report(
    decisionId: string | undefined,
    mandateId: string | undefined,
    outcome: AgentOutcomeKind,
    failure?: { text: string; reason: ActionFailedReason },
  ): Promise<void> {
    if (!decisionId) return;
    const { verifier, agentDid, agentKey } = this.opts;
    const reported = (limits: boolean) => {
      const error = failure && (limits ? failure.reason : failure.text);
      return { decisionEvent: decisionId, outcome, ...(error ? { error } : {}), now: this.opts.now?.() };
    };
    // Humanos holds the key: it challenges and signs the report itself.
    if (!agentKey) {
      const limits = (await this.policyVersion()) !== '0.3';
      await verifier.reportOutcome({ agentDid, ...(mandateId ? { mandate: mandateId } : {}), ...reported(limits) });
      return;
    }
    // Twice at most: a nonce past its end is never signed over and sent (§15.11); a new challenge is asked for.
    for (let asked = 0; asked < 2; asked++) {
      const ch = await verifier.challenge({ agentDid, ...(mandateId ? { mandate: mandateId } : {}) });
      if ('refused' in ch) return;
      if (this.ended(ch)) continue;
      const authority = this.authority(ch, mandateId);
      if (!authority) return;
      const limits = ch.specVersion !== '0.3';
      const sent = reported(limits);
      const hash = limits
        ? limitsOutcomeActionHash(
            authority.mandate ? { mandate: authority.mandate } : { policy: authority.policy! },
            'report_outcome',
            limitsOutcomeParams(decisionId, outcome, sent.error),
          )
        : this.hash(authority, 'report_outcome', outcomeParams(decisionId, outcome, sent.error));
      const pop = await this.sign(agentKey, ch, hash);
      if (this.ended(ch)) continue;
      await verifier.reportOutcome({ ...authority, ...sent, pop });
      return;
    }
  }

  /**
   * One presentation: the challenge for the agent (the mandate's when the call presents one), a PoP over the mandate
   * or, with none, the policy the challenge names, and verify. A verifier that names no policy authorizes nothing
   * without a mandate (v0.3 §21.4). When Humanos holds the agent's key, the call names only the mandate: Humanos
   * challenges, names the policy and signs for the agent itself.
   *
   * v0.4 §15.3 — the call names the tool by its key, carries its own inputs alone and the digest of the definition it
   * was made from, and its proof covers that digest.
   *
   * v0.4 §15.7.2 — refused `tool_changed`, the agent holds another definition than the one the policy or the mandate
   * pins. The definition is fetched again and, when it is another than the one just sent, the call is presented ONCE
   * more, with a fresh challenge and proof. A definition that came back the same, a caller with nothing to fetch
   * from, and a second refusal all leave the refusal as it is: there is no third presentation.
   */
  private async present(call: PresentedCall, mandate?: string, audience?: string): Promise<VerifyOutcome> {
    const sent = digestOf(call.named);
    const outcome = await this.presentOnce(call, mandate, audience);
    if (outcome.decision !== 'deny' || outcome.reason !== 'tool_changed' || !call.refetch || call.refetched) return outcome;
    call.refetched = true;
    let again: GuardTool | undefined;
    try {
      again = await call.refetch();
    } catch {
      return outcome; // the source could not be asked: the refusal stands
    }
    if (!again || digestOf(again) === sent) return outcome;
    call.named = again;
    return this.presentOnce(call, mandate, audience);
  }

  /** One challenge and one `verify`. */
  private async presentOnce(call: PresentedCall, mandate?: string, audience?: string): Promise<VerifyOutcome> {
    const { verifier, agentDid, agentKey } = this.opts;
    const sent = { ...(audience ? { audience } : {}), now: this.opts.now?.() };
    // Twice at most: a nonce past its end is never signed over and sent (§15.11); a new challenge is asked for.
    for (let asked = 0; asked < 2; asked++) {
      const ch = agentKey ? await verifier.challenge({ agentDid, ...(mandate ? { mandate } : {}) }) : undefined;
      if (ch && !('refused' in ch) && this.ended(ch)) continue;
      // v0.4 §15.7.1 — one way to write a call: the tool by its key, its own inputs, the digest of its definition. No
      // policy has a version and no agent is under one. `"0.3"` is said only by a verifier that still decides the old
      // way (this SDK's v0.3 test double): with a key in its challenge, without one where the verifier can be asked.
      const stated = ch && !('refused' in ch) ? ch.specVersion : agentKey ? undefined : await this.policyVersion();
      const limits = stated !== '0.3';
      // §15.3 — `action` in the proof is the tool's key as the call names it (`stripe/create_refund`).
      const tool = limits ? (call.named?.key ?? call.tool) : call.tool;
      const params = limits ? call.args : { ...call.args, tool: call.tool };
      // A tool the guard was not given names no definition, and the verifier refuses it as one that changed.
      const toolDigest = limits ? digestOf(call.named) : undefined;
      const presented = { tool, params, ...(toolDigest !== undefined ? { toolDigest } : {}), ...sent };
      if (!agentKey) return verifier.verify({ agentDid, ...(mandate ? { mandate } : {}), ...presented });
      if (!ch || 'refused' in ch) return { decision: 'deny', reason: ch ? ch.refused : 'pop_invalid', evaluations: [] };
      const authority = this.authority(ch, mandate);
      if (!authority) return { decision: 'deny', reason: 'mandate_required', evaluations: [] };
      const hash =
        toolDigest !== undefined
          ? limitsActionHash(authority.mandate ? { mandate: authority.mandate } : { policy: authority.policy! }, tool, params, toolDigest)
          : this.hash(authority, tool, params);
      const pop = await this.sign(agentKey, ch, hash);
      if (this.ended(ch)) continue; // signing outlasted the nonce
      return verifier.verify({ ...authority, ...presented, pop });
    }
    return {
      decision: 'deny',
      reason: 'nonce_expired',
      evaluations: [],
      detail: 'each challenge had already ended by this clock when it arrived: nothing was sent. Check the clock of the machine the agent runs on.',
    };
  }

  /** v0.4 §15.11 — the challenge's nonce is past its end by this clock. A challenge that states no end never is. */
  private ended(ch: ChallengeGrant): boolean {
    const end = challengeEnd(ch);
    return end !== undefined && (this.opts.now?.() ?? new Date()).getTime() / 1000 >= end;
  }

  /**
   * When Humanos holds the agent's key it challenges itself, so the guard has no challenge to read. It asks the
   * verifier, where the verifier can say, and keeps the answer a minute. Only `"0.3"` changes anything: a verifier
   * that cannot say, or fails, is called the one way v0.4 has (§15.7.1).
   */
  private versionKnown?: { at: number; version: string | undefined };
  private async policyVersion(): Promise<string | undefined> {
    const { verifier, agentDid } = this.opts;
    if (!verifier.policyVersion) return undefined;
    const now = (this.opts.now?.() ?? new Date()).getTime();
    if (this.versionKnown && now - this.versionKnown.at < 60_000) return this.versionKnown.version;
    let version: string | undefined;
    try {
      version = await verifier.policyVersion({ agentDid });
    } catch {
      version = undefined;
    }
    this.versionKnown = { at: now, version };
    return version;
  }

  /** What the PoP binds: the mandate presented or, with none, the policy the challenge named. */
  private authority(ch: ChallengeGrant, mandate?: string): CallAuthority | undefined {
    const { agentDid } = this.opts;
    if (mandate) return { agentDid, mandate };
    return ch.policy ? { agentDid, policy: ch.policy } : undefined;
  }

  /**
   * v0.3's `action_hash`, `JCS({ mandateId | policy, action, params })`: a call a v0.3 verifier decides, and an
   * outcome reported to one. Nothing under a v0.4 policy is signed this way (§15.3).
   */
  private hash(authority: CallAuthority, action: string, params: Record<string, unknown>): string {
    return authority.mandate ? actionHash(authority.mandate, action, params) : policyActionHash(authority.policy!, action, params);
  }

  /** A PoP over one call's `action_hash`, signed through the key provider. */
  private sign(agentKey: ViaAgentKey, ch: { aud: string; nonce: string }, action_hash: string): Promise<string> {
    return buildDelegatedPoP(
      {
        cnf: { jkt: jwkThumbprint(agentKey.publicJwk) },
        aud: ch.aud,
        nonce: ch.nonce,
        iat: Math.floor((this.opts.now?.() ?? new Date()).getTime() / 1000),
        action_hash,
      },
      agentKey.sign,
    );
  }
}
