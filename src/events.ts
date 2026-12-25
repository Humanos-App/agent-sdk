import { CALL_FAILED_REASONS } from '@humanos-ai/via-sdk';
import type { EventType } from '@humanos-ai/via-sdk';
import type { AgentOutcomeKind } from './sdk.js';

/**
 * What came of an allowed call, as the platform records it (v0.4 §4.4): the agent reports it with the same proof of
 * possession as a call (`tool: "report_outcome"`), over `{ mandate | policy, tool, params, noTool: true }`. An allowed
 * call with no outcome after it is itself evidence: the agent stopped in between.
 */
export const AGENT_OUTCOME_EVENTS = ['CALL_COMPLETED', 'CALL_FAILED'] as const;

export type { AgentOutcomeKind } from './sdk.js';

/** The event an outcome is recorded as. */
export const asEventType = (kind: AgentOutcomeKind): EventType =>
  kind === 'completed' ? 'CALL_COMPLETED' : 'CALL_FAILED';

/** v0.4 §15.8.1 — the codes a failed outcome's reason may be: the protocol SDK's `CALL_FAILED_REASONS`. */
export type ActionFailedReason = (typeof CALL_FAILED_REASONS)[number];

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
const isCode = (v: unknown): v is ActionFailedReason => (CALL_FAILED_REASONS as readonly unknown[]).includes(v);

/**
 * v0.4 §15.8.1 — the code a failed tool call is reported under. What the tool answered is never sent: an event is
 * signed into a chain for good, and a tool's error can quote the input it failed on.
 *
 *  - `tool_timed_out`: no answer in time. An abort or a timeout (`AbortError`, `TimeoutError`, `ETIMEDOUT`, MCP's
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
  if (TIMEOUT_NAMES.has(e.name as string) || TIMEOUT_CODES.has(e.code) || status === 408 || status === 504) return 'tool_timed_out';
  if (status !== undefined && status >= 400 && status < 500) return 'tool_refused';
  return depth === 0 && e.cause !== undefined ? failureReason(e.cause, 1) : 'tool_error';
}
