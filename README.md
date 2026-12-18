# @humanos-ai/agent-sdk

Put an AI agent under its organization's **policy**, and a **mandate** where the policy asks for one: a signed,
bounded permission a person grants. The agent holds its own key; every tool call is proved with it and verified by
Humanos *before* the tool runs, and every decision and outcome is written to a signed, hash-chained record.

The VIA protocol itself — credentials, events, verification — is
[`@humanos-ai/via-sdk`](https://github.com/Humanos-App/via-sdk), installed with it. This package is the
agent's side of the wire.

For complete, runnable agents built on it, see
[Humanos-App/agent-kit](https://github.com/Humanos-App/agent-kit).

## What is in it

| | |
|---|---|
| **Keys** — `storedSoftwareKey`, `softwareKeyFromJson`, `softwareKey`, `deviceSelfKey`, `custodialKey`, `attestedKey`, `humanosHoldsKey` | where the agent's key lives, and the evidence Humanos grades it on (v0.3 §16). `storedSoftwareKey` keeps the key in a file across restarts, `softwareKeyFromJson` reads that file's content from a variable where no file persists; `softwareKey` lasts only as long as the process; `humanosHoldsKey` has Humanos hold it |
| **`via`** | the agent's Humanos from its environment: the connector, the key (`HUMANOS_AGENT_KEY` or `.humanos/agent-key.json`), the DID, the guard and the tool registry, one per process |
| **`ViaGuard`** | the gate around every tool call: the mandate it presents, if any → challenge → proof of possession → verify → run or refuse → report the outcome. `check` and `settle` split it for a framework that runs the tool itself |
| **`createViaMcpClient`** | the Humanos connector, authenticated with an API key and its signing secret: the organization's, or an agent key issued for one agent |
| **`McpGuardVerifier`**, **`policyMandates`** | the connector as the guard's verifier, and the mandate each call presents, from the policy (`getPolicy`) and the mandates held (`getMandates`) |
| **`requestMandate`**, **`waitForMandate`** | ask a person for a mandate a tool needs, under a control `getAction` describes or as a one-call authorization, and wait for their answer (`mandateStatus`) |
| **`startViaMcpProxy`** | a governing proxy in front of MCP servers you did not write; `refresh()` declares their new tools |
| **`@humanos-ai/agent-sdk/mcp`**, **`via().mcp`** | the connection wrapper: an MCP client transport with every `tools/list` declared and every `tools/call` checked, the proxy inside the agent's process; `routeStdio` puts a stdio server entry behind the proxy, which `humanos proxy` runs |
| **`registerAgent`** | register the agent's key with the organization, and optionally its tools; Humanos grades how the key is held and answers the agent's DID. With `humanosHoldsKey`, Humanos mints the key and holds it |
| **`declareTools`** | tell Humanos which tools an agent can call, each as its server describes it, one call per service |
| **`@humanos-ai/agent-sdk/ai-sdk`** — `aiSdk()` | Vercel AI SDK 5 and later (so Cloudflare Agents and OpenRouter as a provider): `guard(tools, service)` gives the `ToolSet` back with each `execute` verified first, and declares the tools with their JSON Schema |
| **`@humanos-ai/agent-sdk/claude-agent-sdk`** — `claudeAgentSdk()` | Claude Agent SDK: `gate()` gives the `PreToolUse` / `PostToolUse` hooks that check and settle every call, built-in tools included; `sdkServer` declares an in-process server's tools; `mcpServers` routes stdio servers behind the proxy. With no code, `humanos hook claude` runs the same hooks from `.claude/settings.json` |
| **`@humanos-ai/agent-sdk/langchain`** — `langchain()` | LangChain 1.x and LangGraph: `gate()` is `createAgent` middleware that checks every tool call and declares the agent's tools; `guard(tools, service)` for a graph's own `ToolNode`; `mcp.servers` / `mcp.tools` for `MultiServerMCPClient` |
| **`humanos`** (bin) | `init` (the framework, `.env`, registering, declaring `.mcp.json`, the interception; for Claude Agent SDK the hooks in `.claude/settings.json`, for the others the lines to add), `register`, `declare`, `status`, `restore` (every file `init` changed put back), and what hosts run: `hook claude`, `proxy` |
| **`ToolRegistry`** | every tool a process hands its adapters, declared as one list per service, again only when a service's list changes |
| **`startViaMcpServer`** | expose a guarded agent's tools to an MCP host |
| **`extractFromToolsList`**, **`importActionDraft`** | turn an existing tool surface into a draft action for the organization |
| **`@humanos-ai/agent-sdk/testing`** | `createTestVerifier`: an in-process verifier for testing an agent offline |

## Install

```
npm install @humanos-ai/agent-sdk
```

`@humanos-ai/via-sdk`, the VIA protocol, comes with it, pinned to the version this release was tested on.
Requires Node.js 22 or later. The framework adapters load their framework from the agent's own dependencies:
`ai` for `./ai-sdk`, `langchain` and `@langchain/core` for `./langchain`, `zod` for `./claude-agent-sdk`.

## Use

Setting it up in Claude Agent SDK, Vercel AI SDK, OpenRouter, LangChain, LangGraph or Cloudflare Agents, with
`npx humanos init`: [docs/SETUP.md](docs/SETUP.md).

```ts
import { createViaMcpClient, McpGuardVerifier, policyMandates, registerAgent, storedSoftwareKey, ViaGuard, ViaDeniedError } from '@humanos-ai/agent-sdk';

const client = createViaMcpClient({
  url: 'https://mcptest.humanos.tech/mcp', // Humanos staging
  apiKey: process.env.HUMANOS_API_KEY!,
  signatureSecret: process.env.HUMANOS_SIGNATURE_SECRET!,
});
await client.initialize();

// The key is the agent: a new key registers a new agent, and its mandates stay with the old one. This one is
// created in the file on the first run and loaded on every run after, so registering again answers the same DID.
// Keep the file like the API key: out of the repository, readable only by the agent.
const agentKey = await storedSoftwareKey('.agent-key.json');
const { did } = await registerAgent(client, agentKey);

const guard = new ViaGuard({
  agentKey,
  agentDid: did,
  verifier: new McpGuardVerifier(client),
  mandates: policyMandates(client, did),
});

try {
  const out = await guard.call('issue_refund', { order_id: 'A-1', amount_eur: 40 }, issueRefund);
  console.log(out.result);
} catch (e) {
  if (e instanceof ViaDeniedError) console.log(`blocked: ${e.reason}`); // the tool never ran
  else throw e;
}
```

### When the agent has no safe place for a key

An agent with no secure hardware, or with nowhere to keep a key file across restarts (a container that starts
clean), can have Humanos hold its key (v0.3 §16.14). The client then runs on an **agent key**: an API key the
organization issues for this one agent. The organization's own API key cannot do this, and is refused
`custodial_needs_agent_key`.

```ts
import { createViaMcpClient, humanosHoldsKey, McpGuardVerifier, policyMandates, registerAgent, ViaGuard } from '@humanos-ai/agent-sdk';

const client = createViaMcpClient({
  url: 'https://mcptest.humanos.tech/mcp',
  apiKey: process.env.HUMANOS_AGENT_KEY!, // an agent key, not the organization's API key
  signatureSecret: process.env.HUMANOS_AGENT_KEY_SECRET!,
});
await client.initialize();

const { did } = await registerAgent(client, humanosHoldsKey); // registering again answers the same DID
const guard = new ViaGuard({ agentDid: did, verifier: new McpGuardVerifier(client), mandates: policyMandates(client, did) });
```

- **The guard takes no `agentKey`.** Each call goes without a proof of possession, and Humanos signs for the agent.
  An agent that holds its own key and leaves it out of the guard is refused.
- **The agent key is the agent.** Whoever holds it acts as the agent, so keep it as you would the organization's
  API key.
- **The choice is for good.** Registering binds the agent key to the agent. An agent that later holds its own key
  is a new agent, and its mandates stay with this one. That is why `registerAgent` never treats a missing key as
  "Humanos holds it": `undefined` or anything that is not a key throws before anything reaches Humanos.

### How a call is decided

The organization's policy decides first (v0.3 §21.3): a tool it allows runs, one it refuses is `policy_denied`, one
under a control's rules runs within them, and one it leaves to a person's mandate needs one. A tool it sets nothing
for gets its default, allowed or not. `agentDid` names the agent on every call.

`policyMandates` reads `get_policy` and `get_mandate` once, and presents a held mandate only for a tool the policy
leaves to one: one on the control the policy names first, else any covering the tool, a plain authorization
included. Every other call binds the policy alone. A `mandate_required` deny reads both again, and the guard
presents the call once more when a mandate now fits: a person has just granted one, or the policy changed. Nobody
is asked to confirm a call: one a policy or a mandate puts behind a step-up is refused `stepup_required`.

### Under a v0.4 policy: limits per tool

A v0.4 policy names each tool by its key (`stripe/create_refund`) and pins the digest of its definition (v0.4 §15.3).
The guard writes every call in v0.4's names:

- `verify` carries `mandate` (the mandate's URN, when the call presents one) or `policy`, `tool` (the key), `params`
  (the tool's own inputs) and `toolDigest`, the digest of the definition the call was made from. The proof of
  possession is over `JCS({ mandate | policy, action, params, toolDigest })`, `action` being the tool's key.
- The answer names the event that recorded the decision as `decisionEvent`; `report_outcome` sends it back under the
  same name. A report names no tool, so its proof is over `JCS({ mandate | policy, action: "report_outcome", params,
  noTool: true })`, under the mandate or the policy the reported call was made under.
- A failed call is reported as a code and nothing else: `tool_timeout` (an abort or a timeout), `tool_refused` (the
  tool or its server declined: an MCP `isError` result, an HTTP 4xx) or `tool_error` (anything else), in the
  report's `error` (v0.4 §15.8.1). The tool's own message is never sent to Humanos: an event is signed for good, and
  an error can quote the input it failed on. It stays with you: the guard rethrows the tool's error as it was, and
  the adapters hand the framework the tool's answer. `failureReason(error)` is the mapping; `settle(checked,
  { error, reason })` takes the code from a caller that knows it. `evaluations` carry each rule that ran: `{ in, app?, tool?, expression, passed, reason? }`.
- The challenge ends at its `exp` (epoch seconds). The guard sends no proof made with a nonce past it and asks for a
  new challenge; a verifier that still sends `ttl` is read as `iat + ttl`.

**A tool that changed.** When `verify` refuses a call `tool_changed`, the agent holds another definition than the one
the organization approved. The guard fetches the definition again from where the agent gets its tools (the MCP
server's `tools/list` behind `via.mcp.transport` and the proxy, the tools object given to an adapter, the guard's own
`tools`), and presents the call once more with a fresh challenge and proof. If the definition came back the same, or
the second presentation is refused too, the refusal is returned as it is. A hook that is handed only a tool's name
(Claude's own tools, `humanos hook claude`) has nothing to fetch, and does not retry. With a guard of your own, pass
`refetch` to `check` or `call`:

```ts
await guard.check('create_refund', args, { named: { key: 'stripe/create_refund', definition }, refetch: () => listAgain('create_refund') });
```

**A refusal says what to do next.** Under a v0.4 policy the verifier answers one code per cause (v0.4 §15.8), never
`policy_denied`. `nextStep(refused)` gives the agent's next step for each, and the adapters, the proxy and the
connection wrapper put it in the words the model reads:

| Code | Next step |
|---|---|
| `tool_not_covered` | a member adds the tool to the policy; under a `mandate` default, a mandate that lists it |
| `tool_denied` | switched off by the organization: do not retry, no mandate opens it |
| `tool_changed` | already fetched again: a member must review the tool as it is now |
| `param_undeclared` | call again without the input the answer names (`input`) |
| `rule_failed` | the answer's `evaluations` name the expression that failed: call again inside the limit |
| `agent_assurance_insufficient` | the operator attests the key again, or registers one held more securely |
| `accreditation_insufficient`, `agent_not_allowed`, `policy_outdated` | the organization's to change: do not retry |
| `route_required` | call it through Humanos |
| `mandate_required`, `grantor_not_allowed` | ask who may approve it (`consent` or `approvers` in the answer) |
| `one_call_required` | ask for the approval of this exact call (`requestMandate` with `call`) |
| `credential_expired`, `consent_invalid` | ask for a new mandate |
| `semantic_denied` | outside the approved words: a mandate whose description covers it |
| `reviewer_unavailable` | try once more later, then stop |

A v0.3 answer's `policy_denied` and `semantic_review` are still read.

**Asking for a mandate.** `toolLimits(tool, limits)` writes a tool's part of a request: its key, the `digest` of its
definition and one rule per limit. An input is written by its bare name (`amount`), a condition on a list's items
with `[]` (`tags[]`); `in` with one value is fine to send, the issuer signs it as `==`. The operators `every_in`,
`none_in`, `every_starts_with`, `every_ends_with` and `every_contains` are gone and are refused before anything is
sent.

### When a tool needs a person's mandate

A `mandate_required` deny says what to ask for in `ViaDeniedError.request`: a guardrail under one of `actionIds`, whose
limits `getAction` describes, or, with no control for the tool, an authorization in plain words. Whom to ask and the
limits' values come from your agent's own context:

```ts
import { getAction, requestMandate, waitForMandate, ViaDeniedError } from '@humanos-ai/agent-sdk';

try {
  await guard.call('issue_refund', args, issueRefund);
} catch (e) {
  if (!(e instanceof ViaDeniedError) || e.reason !== 'mandate_required' || !e.request) throw e;
  const req =
    e.request.kind === 'guardrail'
      ? await requestMandate(client, did, {
          kind: 'guardrail',
          actionId: e.request.actionIds[0]!,
          userParams: limitsFor(await getAction(client, e.request.actionIds[0]!)), // yours: the values the person sets
          contact,
        })
      : await requestMandate(client, did, { kind: 'authorization', name: 'Refund A-1', terms: 'Refund order A-1, €40', contact });
  show(req.consentCard.link); // the person approves on their own device
  if ((await waitForMandate(client, req)).phase === 'ACTIVE') await guard.call('issue_refund', args, issueRefund);
}
```

An authorization asks for one call, ending in an hour, unless `maxExecutions` and `validUntil` say otherwise: with no
rules, it opens every tool the policy leaves to a mandate without naming a control. `waitForMandate` returns once the
person decides (`ACTIVE`, `REJECTED`, `INACTIVE`), or still `PENDING` at the earlier of the consent link's expiry and
ten minutes (`until` changes it; `signal` stops it). The call after an approval presents the new mandate on its own.
`mandateStatus` asks once, for a builder that waits its own way.

## Govern MCP servers you did not write

```ts
import { createStdioTransport, startViaMcpProxy, connectUpstream, declareTools } from '@humanos-ai/agent-sdk';

const proxy = await startViaMcpProxy({
  upstreams: [await connectUpstream({ service: 'Slack', url: 'https://mcp.slack.com/mcp', headers: { Authorization: `Bearer ${slackToken}` } })],
  humanos: client,
  agentKey,
  did,
});
createStdioTransport().run(proxy);

// Declaring new tools is the agent's job: when a server's tools change, say so.
await proxy.refresh('Slack');

// An agent that stops using a service: Humanos keeps its tools, marked no longer declared.
await declareTools(client, did, [], { emptyServices: ['Files'] });
```

Per call, the proxy presents a mandate only for a tool the organization's policy leaves to one: the one whose
person's `allowed_tools`, or whose action's `tools`, names the tool. Every other call is decided on the policy alone.

A call to a remote server reached over `https` names that server's origin as the receiver, and an `allow` then
carries the call proof (v0.3 §16.16): the decision token and the agent's record token, both signed by Humanos. The
proxy sends them with the call, unchanged: in `_meta` (`tech.humanos/call-proof`, `tech.humanos/agent-record`) and in
the `Humanos-Call-Proof` and `Humanos-Agent-Record` headers. The server checks them offline with the protocol SDK's
`verifyCallProof`. A local or plain-`http` server is named no receiver and gets no proof. With `decorateCall`, what
the call carries is yours; `callProofExtra(outcome)` gives the proof's part.

At start, and on each `refresh`, every tool is declared to Humanos as its server describes it:
schemas, annotations and the server it comes from, never cut by the SDK (Humanos caps long text
itself, the same way for every agent). A `refresh` declares again only the services whose tools
changed. A service is declared in one call of at most 500 tools; past that, and when the agent
reaches its tool limit, the proxy warns (`onWarning`, stderr by default). This needs a Humanos
platform that takes full tool definitions: an earlier one refuses descriptions over 1,000
characters.

## Test without a platform

```ts
import { ViaGuard, softwareKey } from '@humanos-ai/agent-sdk';
import { createTestVerifier } from '@humanos-ai/agent-sdk/testing';

const agentKey = await softwareKey();
const t = createTestVerifier({
  rules: [{ name: 'cap', expression: "executionParams.tool != 'pay' || executionParams.amount <= userParams.limit" }],
  userParams: { limit: 100 },
  agentKey,
});
const guard = new ViaGuard({ mandate: t.mandate, compiled: t.compiled, agentKey, agentDid: 'did:web:agent.test', verifier: t.verifier });
await guard.call('pay', { amount: 500 }, pay); // throws ViaDeniedError: rule_failed
```

Give it a `policy` (`{ tools: { pay: 'mandate', search: 'allow' }, default: 'deny' }`) and it decides first, as the
connector does: the mandate decides only the tools the policy leaves to one.

## Develop

Every test tier, what it proves and how to run it: [docs/TESTING.md](docs/TESTING.md).

Requires Node.js 22 or later.

```
npm ci
npm run check-types
npm test
npm run build     # dist/: ES modules + type declarations
```

The framework tests run each adapter inside its real framework: the framework's own agent loop and Anthropic
provider against a scripted model server, a fake Humanos connector deciding on a test policy, and real MCP servers
(stdio and HTTP). Every framework passes the same contract (`test/frameworks/contract.ts`). Their frameworks are
devDependencies, except the heavy test-only ones (Claude Agent SDK's native engine, and wrangler with Cloudflare
Agents, which run a Worker in workerd): they install apart, so `npm ci` stays light:

```
(cd test/frameworks && npm ci)
npm run check-types:frameworks
npm run test:frameworks
```

The live tier runs the same drivers on a real model (Claude Haiku) against the dev platform, as one agent of a test
organization whose policy is set by hand. It needs `HUMANOS_LIVE_API_KEY`, `HUMANOS_LIVE_SIGNATURE_SECRET` and
`ANTHROPIC_API_KEY` (in the environment or `test/.env`), skips without them, and runs only by hand:
`npm run test:live`, or the `live` workflow.

`npm ci` also builds `dist/` (`prepare`).

To release: give the CHANGELOG's Unreleased section its version, then publish a GitHub Release from `main` with the tag
`v<version>`. The `release` workflow runs the whole CI, sets the version from the tag on its runner (the build writes it
into the client), and publishes to npm with the `NPM_TOKEN` secret. Nothing else publishes: not a push, a merge or a
tag alone.
