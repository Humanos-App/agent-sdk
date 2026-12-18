import { ACTION_FAILED_REASONS } from '@humanos-ai/via-sdk';
import type { EventType } from '@humanos-ai/via-sdk';
import type { AgentOutcomeKind } from './sdk.js';

/**
 * The two-phase outcome kinds. **They landed upstream on 2026-09-03**: both are in
 * `sdk-v03`'s `EVENT_TYPES`, `EVENT_SCOPE` maps them to `credential`, and v0.3 §2.1
 * specifies them. This comment previously said they were deliberately kept OUT of the
 * spec and the SDK — that was true when written and stopped being true when they were
 * added to the union without it being updated.
 *
 * Why they exist: the chain otherwise records DECISIONS, not EXECUTIONS — a
 * `VERIFICATION_APPROVED` followed by a crash leaves signed history claiming an
 * authorization that may never have become an act. Two-phase closes that:
 *
 *   VERIFICATION_APPROVED  (the decision — verifier-signed, pre-execution)
 *     └─ ACTION_COMPLETED | ACTION_FAILED  (the outcome — gateway-signed, agent-attested)
 *
 * The outcome is REPORTED by the agent and AUTHENTICATED with the same §16.6
 * PoP mechanics as any action (`action: "report_outcome"`, params binding the
 * decision event id + outcome; under a v0.4 policy over `{ mandate | policy,
 * action, params, noTool: true }`, v0.4 §15.3), so "what happened after the approval" is a
 * cryptographically attributable claim, not gateway hearsay. A decision event
 * with no outcome event after it is itself evidence: the visible crash window.
 *
 * Still 🔮 on the platform side: nothing persists an outcome event yet (v0.3 §11).
 */
export const AGENT_OUTCOME_EVENTS = ['ACTION_COMPLETED', 'ACTION_FAILED'] as const;

/**
 * The exact params object BOTH sides hash for the report PoP (`action_hash` binds it, A6). The VIA
 * SDK's own since 0.6.0, so the guard and the verifier build it with one function.
 */
export { outcomeParams, type AgentOutcomeKind } from './sdk.js';

/**
 * Map a prototype outcome kind onto the EventType. (Since the sdk-v03 cutover
 * the kinds are REAL union members — the old widening cast is retired; this
 * stays as the naming boundary.)
 */
export const asEventType = (kind: AgentOutcomeKind): EventType =>
  kind === 'completed' ? 'ACTION_COMPLETED' : 'ACTION_FAILED';

/** v0.4 §15.8.1 — the codes a failed outcome's reason may be: the protocol SDK's `ACTION_FAILED_REASONS`. */
export type ActionFailedReason = (typeof ACTION_FAILED_REASONS)[number];

const TIMEOUT_NAMES = new Set(['AbortError', 'TimeoutError']);
const TIMEOUT_CODES = new Set<unknown>([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  -32001, // MCP: the request timed out
]);
const isCode = (v: unknown): v is ActionFailedReason => (ACTION_FAILED_REASONS as readonly unknown[]).includes(v);

/**
 * v0.4 §15.8.1 — the code a failed tool call is reported under. What the tool answered is never sent: an event is
 * signed into a chain for good, and a tool's error can quote the input it failed on.
 *
 *  - `tool_timeout`: no answer in time. An abort or a timeout (`AbortError`, `TimeoutError`, `ETIMEDOUT`, MCP's
 *    request timeout, HTTP 408 or 504).
 *  - `tool_refused`: the tool or its server declined the call. An error that says so (`reason: 'tool_refused'`, as
 *    the adapters mark an MCP `isError` result), or one carrying an HTTP 4xx status.
 *  - `tool_error`: anything else.
 *
 * Read from the error's shape (`reason`, `name`, `code`, `status`, and its `cause` once), never from its text.
 */
export function failureReason(error: unknown, depth = 0): ActionFailedReason {
  if (typeof error !== 'object' || error === null) return 'tool_error';
  const e = error as { reason?: unknown; name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; response?: { status?: unknown }; cause?: unknown };
  if (isCode(e.reason)) return e.reason;
  const status = [e.status, e.statusCode, e.response?.status].find((s): s is number => typeof s === 'number');
  if (TIMEOUT_NAMES.has(e.name as string) || TIMEOUT_CODES.has(e.code) || status === 408 || status === 504) return 'tool_timeout';
  if (status !== undefined && status >= 400 && status < 500) return 'tool_refused';
  return depth === 0 && e.cause !== undefined ? failureReason(e.cause, 1) : 'tool_error';
}
