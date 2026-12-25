/**
 * `@humanos-ai/agent-sdk` — what an agent builder installs.
 *
 * The VIA protocol (credentials, events, verification) lives in the VIA SDK;
 * this package is the AGENT SIDE of the wire: hold a key (provably — §16.5
 * evidence), join a platform (actor genesis), receive a mandate, and run every
 * tool call through the guard. Plus the MCP connector, so apps that speak MCP
 * (Claude Desktop, Cursor, …) get governed without changing a line.
 */
// Key custody + evidence (§16.5) — assurance is produced here, VERIFIED there, and the
// evidence type is the protocol SDK's own `ConfinementEvidence`, so what this package emits
// is exactly what `registerAgentKey` validates.
export {
  softwareKey,
  storedSoftwareKey,
  softwareKeyFromJson,
  registrationProof,
  deviceSelfKey,
  custodialKey,
  attestedKey,
  forgedAttestedKey,
  buildDelegatedPoP,
  // Dev-only: the sim KMS oracle a verifier resolves a CustodyRef through, and the attestation
  // root it must pin for `attestedKey` quotes to validate.
  simKmsDescribeKey,
  devNitroCa,
  attestationRootPem,
} from './key-provider.js';
export type { ViaAgentKey, StoredKey, ConfinementEvidence, Assurance, Binding } from './key-provider.js';

// The PEP — every tool call: the mandate it presents, if any → challenge → PoP → verify → execute/refuse.
export { ViaGuard, ViaDeniedError, challengeEnd } from './guard.js';
export type { GuardOptions, GuardCallOptions, GuardCallOutcome, GuardCallContext, GuardCheck, CallMandate, MandateSource, RefetchTool } from './guard.js';

// The platform transport.
export { MiniPlatformClient } from './client.js';
export type { JoinResult } from './client.js';

// Two-phase outcome kinds (CALL_COMPLETED / CALL_FAILED).
export { AGENT_OUTCOME_EVENTS, asEventType, failureReason } from './events.js';
export type { AgentOutcomeKind, ActionFailedReason } from './events.js';

// The plain-language reasons a refusal is given in, and the JSON-RPC message the MCP pieces exchange.
export { defaultPlainReason } from './mcp/server.js';
// A refusal's code (v0.4 §15.8), why in plain words, and the agent's next step.
export { LIMITS_REFUSALS, nextStep } from './mcp/refusal.js';
export type { Refused } from './mcp/refusal.js';
export type { JsonRpcMessage } from './mcp/server.js';
export { createStdioTransport } from './mcp/stdio.js';

// The governing proxy — ViaGuard in front of MCP servers you did not write (Slack's, Gmail's, …):
// the servers' tools merged, declared to Humanos by service, every call verified before it reaches them.
export { startViaMcpProxy, pickMandate, declaredParams, callProofExtra } from './mcp/proxy.js';
export type { ViaMcpProxyConfig, ViaMcpProxy, ProxiedTool } from './mcp/proxy.js';
export { connectUpstream, inProcessUpstream } from './mcp/upstream.js';
export type { Upstream, UpstreamSpec, UpstreamServer, UpstreamTool, UpstreamResult, UpstreamCallExtra } from './mcp/upstream.js';

// Declaring tools — any agent's, not only the proxy's: each tool as its server describes it, one
// call per service.
// `guardTool`: a tool as the guard names it under a v0.4 policy (its key and its declared definition), for code that
// calls the guard itself rather than through a framework adapter.
export { declareTools, guardTool, DECLARE_TOOLS_MAX } from './mcp/declare.js';
export type { DeclaredTool, DeclareToolsOptions, ServiceDeclaration } from './mcp/declare.js';
// Every tool the adapters of one process see, declared as one list per service.
export { ToolRegistry } from './mcp/tool-registry.js';
export type { ToolRegistryOptions } from './mcp/tool-registry.js';

// Registering — the agent's key, graded by how it is held, and the DID every call after names.
export { registerAgent, recoverAgent, humanosHoldsKey } from './mcp/register.js';
export type { RegisteredAgent, RecoveredAgent, KeyRecoveryChallenge, RegisterAgentOptions, HumanosHeldKey } from './mcp/register.js';

// The agent's Humanos from its environment — connector, key, DID, guard and registry — what framework adapters build on.
export { via, HUMANOS_MCP_URL } from './via.js';
export type { Via, ViaOptions } from './via.js';

// The MCP CLIENT — the other direction: consuming the Humanos connector's tools with the
// organization's API key (journey A4 / direction D3 in spec/MCP-JOURNEYS.md).
export { createViaMcpClient, signRequest, ViaMcpAuthError } from './mcp/client.js';
export type { ViaMcpClient, ViaMcpClientOptions, ViaToolResult } from './mcp/client.js';

// The GuardVerifier over that client — the connector as the verifier (flow B in
// spec/END-TO-END-FLOWS.md), plus the startup questions "which mandates do I hold?" and "what does
// my organization's policy let me do?", and the guard's mandate source built on both.
export { McpGuardVerifier, McpVerifierError, getMandates, getPolicy, policyMandates, coveringMandate, mandateCoverage } from './mcp/guard-verifier.js';
export type { HeldMandate, GuardMandate, AgentPolicy, ToolAccess, PolicyMandates, PolicyMandatesOptions } from './mcp/guard-verifier.js';

// Asking a person for a mandate: the request, and its answer, waited for.
export { requestMandate, toolLimits, mandateStatus, waitForMandate, WAIT_DEFAULT_MS } from './mcp/mandate-request.js';
export type { MandateRequestInput, RequestedTool, MandateRequested, MandateStatus, WaitForMandateOptions } from './mcp/mandate-request.js';
export type { StdioTransport } from './mcp/stdio.js';

// The wire contract.
export type {
  VerifyOutcome,
  GuardVerifier,
  VerifyInput,
  ReportOutcomeInput,
  ChallengeGrant,
  // v0.3 §21.4 — who a call is for, and the mandate or policy its PoP binds.
  CallAuthority,
  MandateRequestHint,
  GuardTool,
  McpTool,
} from './types.js';
