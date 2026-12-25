# Changelog

## Unreleased

- **`recoverAgent(client, key, challenge)`** gives an agent that lost its own key a new one, over the connector's
  `recover_key` (VIA v0.4 §2.3). The agent keeps its DID; the challenge comes from the Humanos dashboard.
- **Release 1's final names (VIA v0.4 §15.11).** Built on the `@humanos-ai/via-sdk` release 1 build of 2026-12-25.
  Breaking: `mandateId` is `mandate` everywhere, the connector's answers included; `decisionEvent` is `viaEvent`;
  `maxExecutions` is `maxCalls`; a condition's `operator` is `op`; the proof's `action_hash` is `call_digest`, over
  `tool` where it said `action`; `ACTION_COMPLETED` and `ACTION_FAILED` are `CALL_COMPLETED` and `CALL_FAILED`; the
  failure code `tool_timeout` is `tool_timed_out`; evidence types are `device_self` and `attestation_eat`.
  Re-exports: `callDigest`, `limitsCallDigest`, `limitsOutcomeCallDigest`, `CALL_FAILED_REASONS`; `policyActionHash`
  is gone.
- **VIA v0.4 is the protocol's first version: v0.3 is gone.** Breaking. A mandate not marked `"0.4"` covers nothing
  and is never presented, and a guard built around one throws; the client's handshake states `["0.4"]`. Removed:
  - MCP extraction and the connector server: `startViaMcpServer`, `ViaMcpServer`, `ViaMcpConfig`,
    `extractFromToolsList`, `ExtractOptions`, `ExtractedDraft`, `ExposurePolicy`, `toWireTools`, `McpTool`,
    `McpToolProperty`, `McpToolsList`.
  - Actions and delegation: `getAction`, `ActionView`, `ActionParam`, `importActionDraft`, `ImportActionOptions`,
    `ImportActionResult`, `delegationParams`, `GrantorParam`.
  - The v0.3 test verifier: `createTestVerifier`, `TEST_POLICY`, `TestAccess`, `TestDecision`, `TestOutcome`,
    `TestRule`, `TestVerifierOptions`. `createLimitsTestVerifier` replaces it.
  - `AUTHORIZATION_DEFAULT_MS`, `CompiledLike`; the guardrail and authorization requests (a request is
    `kind: 'limits'`); the refusals `execution_params_invalid`, `exposure_cap_exceeded`, `required_param_missing`,
    `stepup_required`, `semantic_review`, `tool_not_delegated` and `parent_not_active`.
- **v0.4 names, settled before release 1 (VIA v0.4 §15.11, §15.8).** Built on the `@humanos-ai/via-sdk` v0.4 build
  of 2026-12-18. Breaking for a `GuardVerifier` of your own and for code that reads these names:
  - `VerifyInput.toolHash` is `toolDigest`; `CallAuthority.mandateId` (so `VerifyInput`, `ReportOutcomeInput` and
    `challenge`'s input) is `mandate`; `ReportOutcomeInput.decisionEventId` is `decisionEvent`.
  - `VerifyOutcome.decisionEventId` is `decisionEvent`;
    `toolProven: false` is `toolUnproven: true`; `reviewed` is `review { id?, version?, verdict }`; an evaluation
    under a v0.4 policy is `{ in, app?, tool?, expression, passed, reason? }`.
  - `ChallengeGrant.exp` is the nonce's end; `ttl` is optional and read only from a verifier that sends no `exp`.
  - `RequestedTool.hash` is `digest` (`toolLimits` writes it); `AgentPolicy.tools[].hash` is `digest`; a `limits`
    mandate request takes no `maxAttestationStaleness` (a v0.4 mandate carries none).
  - Re-exported from the protocol SDK: `toolDefinitionDigest`, `nameOnlyDigest` (were `toolDefinitionHash`,
    `nameOnlyHash`), `limitsOutcomeParams`, `Review`, `ReviewVerdict` (was `ReviewerPart`).
  - `createLimitsTestVerifier` records `LimitsTestDecision { decisionEvent, mandate, toolDigest }` and
    `LimitsTestOutcome { decisionEvent }`, and its challenge carries `exp`.
  - The guard's own results keep their names: `GuardCheck.mandateId`, `GuardCheck.decisionId`,
    `ViaDeniedError.mandateId`.
- **An outcome report's own proof (v0.4 §15.3).** Built on the `@humanos-ai/via-sdk` v0.4 build `2026-12-23a`. The
  guard signs a report over the protocol SDK's `limitsOutcomeActionHash`,
  `JCS({ mandate | policy, action: "report_outcome", params, noTool: true })`, in place of a tool call's wrapper
  (`mandateId`, or no fourth member). `createLimitsTestVerifier` checks a report's proof that way
  (`verifyAgentBinding`, `noTool: true`), spends its nonce, and refuses one signed the old way
  (`action_hash_mismatch`) and one with no proof. Breaking for a verifier that checked a report the old way.
- **A failed outcome is a code, never the tool's text (v0.4 §15.8.1).** The report's `error` is one of the protocol
  SDK's `ACTION_FAILED_REASONS`: `tool_timeout` (an abort, a timeout, HTTP 408 or 504), `tool_refused` (an MCP
  `isError` result, an HTTP 4xx) or `tool_error`. The tool's message is not sent at all; the caller still gets the
  tool's own error or answer. New: `failureReason(error)`, the type `ActionFailedReason`, and
  `settle(checked, { error?, reason? })` for a caller that knows the code.
- **A tool that changed is fetched again (v0.4 §15.7.2).** A call refused `tool_changed` fetches the tool's
  definition again and is presented once more, with a fresh challenge and proof: the connection wrapper and the
  proxy list the server again, the AI SDK, LangChain and Claude Agent SDK adapters describe the tool again, the
  guard asks its `tools` again. `check` and `call` take `refetch`. No retry when the definition came back the same,
  when the retry is refused, or where a hook was handed only a name.
- **A refusal's next step (v0.4 §15.8).** `nextStep` and `LIMITS_REFUSALS` cover the seventeen codes a v0.4 policy
  answers; `refusalText` and the adapters' words end with the step in place of a fixed "Do not retry".
  `ViaDeniedError.outcome` is the verifier's answer.
- The guard sends no proof made with a nonce past the challenge's end: it asks for a new challenge, once, and
  refuses the call `nonce_expired` itself if that one has ended too.
- A mandate request writes an input by its bare name and refuses an operator v0.4 dropped (`every_in`, …) before
  anything is sent.
- `@humanos-ai/via-sdk` is a dependency, pinned to `0.8.1` (was the peer `^0.8.1`): `npm install @humanos-ai/agent-sdk`
  installs it, and an agent runs the protocol code this release was tested on. An agent that installs via-sdk itself
  at another version gets its own copy beside this one, which is harmless: the SDK passes only plain data across.

## 0.4.3

`registerAgent(client, humanosHoldsKey)` and a guard with no key need a Humanos platform where an agent key registers
an agent with no key and verifies its calls without a proof (v0.3 §16.14), which production does not serve yet.
Everything else in this release works on production today.

- `registerAgent(client, humanosHoldsKey)`: Humanos mints the agent's key and holds it, for an agent with no secure
  place to keep one. Only under an agent key issued for this agent; the organization's API key is refused
  `custodial_needs_agent_key`. No challenge is asked for. The answer says `custody: 'platform'`.
- `registerAgent` refuses a key it was not given (`undefined`, `null`, anything that is not a key) with a
  `TypeError` before it calls Humanos. A key left out by mistake would otherwise be an agent whose key Humanos holds,
  for good.
- `ViaGuard` without `agentKey`, and the proxy's `agentKey` likewise: no challenge and no proof, as Humanos signs for
  the agent.
- `VerifyInput.pop` and `ReportOutcomeInput.pop` are optional: a `GuardVerifier` of your own now reads `pop` as
  `string | undefined`. `McpGuardVerifier` sends no `pop` field when there is none.
- `createTestVerifier` without `agentKey`: calls with no proof are decided as the connector decides them under an
  agent key, and one with a proof is `pop_invalid`. With `agentKey`, a call with no proof throws, as the connector
  refuses it.

- `humanos help` (also `--help`, `-h`, `<command> --help`) lists every command with examples; `--version`.
- The adapters share one check (failing closed, one set of words for a refusal), one run that reports the outcome
  once, and one routing of stdio MCP entries (`src/adapters/shared.ts`). With it: LangChain's `gate` no longer
  reports a call twice when reporting its outcome fails, and LangChain's `guard` reports a tool that answers with an
  error `ToolMessage` as failed.
- `humanos init --yes` with more than one framework refuses to pick, naming `--framework`; a wrong answer to the
  question is asked again. `restore` follows only records of files in the project. The CLI no longer loads zod: the
  Claude hooks are `claude-hooks.ts`, apart from the adapter.
- `humanos init` keeps the framework answer in `.humanos/init.json`: a run that stopped for `.env`, and every run
  after, does not ask again (`--framework` changes it; `restore` forgets it). It names OpenRouter and Cloudflare
  Agents projects by their own names, not "Vercel AI SDK". The lines it prints say which one changes the agent's
  existing call (`tools: humanos.guard(tools, '<service>')`, LangChain's `middleware`), name the package as the
  service, and say what a service is. For Claude Agent SDK it says a Claude Code session in the folder is checked
  too. `register` drops the `graded:` line, and says so only when Humanos registered the key below what it claimed.
- Published to npm as `@humanos-ai/agent-sdk`, with the VIA protocol as the peer `@humanos-ai/via-sdk` (was
  `@humanos/agent-sdk` and `@humanos/via-sdk-v03`, installed from GitHub): `npm install @humanos-ai/agent-sdk
  @humanos-ai/via-sdk`. A GitHub Release published by hand is the only thing that publishes (the `release` workflow,
  after the whole CI). The client's version is package.json's, written at build.
- Node.js 22 or later (was 20): AI SDK 7 and its providers require it, and Node 20 reached end of life in April
  2026. CI runs 22 and 24, as via-sdk's does.
- `ViaGuard.check(tool, args)` and `ViaGuard.settle(checked, { error? })`: `call` in two halves, for a framework that
  decides a call in one hook and runs the tool itself. `settle` takes the check or its plain `decisionId` and
  `mandateId`, so a hook in another process can report. `call` is now `check`, run, `settle`, unchanged.
- `via(options?)`: the agent's Humanos from its environment (`HUMANOS_API_KEY`, `HUMANOS_SIGNATURE_SECRET`,
  `HUMANOS_MCP_URL`, `HUMANOS_AGENT_KEY`, `HUMANOS_DIR`, over the working directory's `.env`): the connector, the key,
  the DID (registering the key when it has none; `registration` then holds what registering answered), the guard
  and the tool registry. One per process without options.
- `softwareKeyFromJson(json)`: `storedSoftwareKey`'s key from the key file's content, for an agent with no disk.
- `@humanos-ai/agent-sdk/mcp` and `via().mcp`: `transport(service, inner, { origin? })` wraps an MCP client transport
  (AI SDK's `MCPTransport`, the MCP SDK's `Transport`). Each `tools/list` answer is declared under `service`; each
  `tools/call` is checked before it is sent. A refused call never leaves the process, and the framework gets the
  proxy's refusal text as the tool's result. An allowed one carries the call proof in `_meta` (for an `https`
  origin) and is settled when the server answers. `checks(service, tool)` and `runChecked(fn)` keep a call
  checked once when a framework hook also sees it.
- `routeStdio(spec)` and `humanos proxy --service <name> -- <command> <args…>`: a stdio server entry behind
  the governing proxy, as the project's own agent (`via()`). The package now has a `bin`.
- `McpServerSpec`: the one type an MCP server is named with; `UpstreamSpec` stays as its alias. The proxy's refusal
  text moved to `refusalText`, shared with the connection wrapper.
- `@humanos-ai/agent-sdk/ai-sdk`: `aiSdk(via?)`. `guard(tools, service)` hands a `ToolSet` back with each `execute`
  checked, run and settled (a refusal throws, and AI SDK gives the model the error); it declares the tools, their
  schemas through AI SDK's `asSchema`. A tool with no `execute`, or one a wrapped connection or routed service
  checks, is left as it is. `ai` is an optional peer (>=5). Passes the contract through `generateText` and
  `streamText`, with MCP over `@ai-sdk/mcp`.
- `@humanos-ai/agent-sdk/claude-agent-sdk`: `claudeAgentSdk(via?)`. `gate(existing?)` gives `PreToolUse` (check;
  refuse with the reason, or say nothing so the agent's own permissions decide; `onFailure: 'block'`),
  `PostToolUse` and `PostToolUseFailure` (settle), ahead of the agent's own hooks. An MCP tool
  (`mcp__<server>__<tool>`) is checked as `<tool>` under its server's service, a built-in tool under
  `Claude Agent SDK`. `sdkServer(options, service?)` declares an in-process server's tools (zod shapes as JSON
  Schema); `mcpServers(servers)` routes stdio entries behind the proxy. `zod` is an optional peer.
- `humanos init [--framework …] [--yes]`: finds the framework in `package.json` (asks when several, or to
  confirm; frameworks not supported yet take the custom path), adds the connector's credentials to `.env` empty when
  missing, ignores `.humanos/`, registers the agent, declares `.mcp.json`'s servers, and writes Claude Agent SDK's
  hook commands into `.claude/settings.json` (other frameworks: the lines to add, printed). Every file it changes is
  recorded with a copy of its prior content in `.humanos/init.json`.
- `humanos restore [--force]`: puts every file `init` changed back byte for byte; one changed since is left
  and named. `register`, `declare [--mcp <file>] [--entry <module> --framework --service]` and `status` too.
- `@humanos-ai/agent-sdk/langchain`: `langchain(via?)`. `gate({ service? })` is `createAgent` middleware:
  `wrapToolCall` checks each call (a refusal is an error `ToolMessage`; Humanos unreachable refuses) and settles it
  from the `ToolMessage` the tool answered; `wrapModelCall` declares the agent's tools on its first model call.
  `guard(tools, service)` wraps tools for a LangGraph `ToolNode`. `mcp.servers` routes `MultiServerMCPClient`'s stdio
  servers behind the proxy; `mcp.tools(client)` records each tool's server and the MCP tool's own name (the client
  prefixes `<server>_`), which is the name checked. `langchain` and `@langchain/core` are optional peers.
- `humanos hook claude`: the same hooks as a command, for `.claude/settings.json` (the SDK loads it by
  default), so an agent with no Humanos code is governed. The decision waits in `.humanos/pending/` between the two
  hook processes. It fails closed: a `PreToolUse` it cannot check answers deny.
- `via().mcp.route(spec, via?)` remembers the service it routed, and `checks` answers true for its tools.
- `via({ cwd })`: the project `.env` and `.humanos` are read from.
- The live tier (`npm run test:live`, the by-hand `live` workflow): the framework drivers on a real model against
  a real platform (dev, or a local stack with `HUMANOS_LIVE_MCP_URL`). Its preflight declares the live tools and,
  until the test organization's policy gives them Allow, Deny and Restrict (a control keeping `percent` under 10),
  fails naming what to set in the dashboard. Each framework: an allowed call runs and its outcome is recorded, a
  denied one never runs, a restricted one runs within the limit and is refused `policy_denied` over it.
- Cloudflare Agents tested in the Workers runtime: an `Agent` (a Durable Object) run by workerd through wrangler, its
  tools through the AI SDK adapter. agent-sdk runs under `nodejs_compat`; a Worker has no disk, so the agent's key
  comes from a secret (`HUMANOS_AGENT_KEY`) handed to `via({ env })` with the connector's credentials.
- OpenRouter tested as an AI SDK provider (`@openrouter/ai-sdk-provider`): the scripted model also speaks the
  OpenAI-compatible Chat Completions API, so the contract runs over OpenRouter's wire; the live tier runs it on a real
  OpenRouter model with `OPENROUTER_API_KEY`.
- Tested at each adapter's lowest version too (a CI matrix: latest, lowest, AI SDK 6): AI SDK 5.0.0, 6.0.0 and 7;
  LangChain `langchain` 1.0.1 with `@langchain/core` 1.0.1; Claude Agent SDK 0.3.142 and 0.3.317. The LangChain peers
  are `^1.0.1`, the lowest that installs consistently.
- Framework tests (`npm run test:frameworks`, a CI job of its own): a scripted Anthropic model server, a fake
  connector on `createTestVerifier` (in process, and on HTTP with the request signature checked), the support desk's
  MCP server over stdio and HTTP, and the contract every framework driver must pass. The first driver is an agent
  written straight on `@anthropic-ai/sdk`, through `via()`, the guard and `via().mcp`.
- `ToolRegistry`: declares every tool added, as one list per service, so tool sets of one service added apart do
  not replace each other on the platform.

## 0.4.2

The version stays on 0.4.x until the spec has a new version.

- `registerAgent(client, key, { tools? })`: the connector's `register_challenge` and `register`, the key's evidence
  bound to the nonce; answers the agent's DID, the rung Humanos granted, and `existing` for a key already registered.
  `tools` records the agent's tools with the registration, as `declareTools` would (at most `DECLARE_TOOLS_MAX`).
- `storedSoftwareKey(file)`: `softwareKey`'s rung for an agent that restarts. The key lives in a file only its owner
  can read, created on the first run and loaded after, so the agent keeps its DID and its mandates (until Humanos has
  key rotation, v0.3 §16.5, a new key is a new agent). The file is the one agent-kit's `lib/stored-key.ts` writes.

## 0.4.1

- The client names its own version in `clientInfo` again: 0.4.0 reported `0.3.0`.

## 0.4.0: the call proof

Needs a Humanos platform whose verify takes `audience` (v0.3 §16.16). Bundles sdk-v03 0.8.0, which agents and the
servers they call share as a peer (`^0.8.0`).

**New**

- The proxy names a remote `https` server's origin as each call's receiver, and sends the call proof an `allow`
  carries with the call: both tokens in `_meta` and in the `Humanos-Call-Proof` / `Humanos-Agent-Record` headers.
  `callProofExtra(outcome)` builds that part for a `decorateCall` of your own.
- `ViaGuard.call` takes `{ audience }`; `VerifyInput.audience` and `VerifyOutcome.callProof`. An upstream reached
  over HTTP records its `origin`.

## 0.3.0: the policy first

Needs a Humanos platform whose verify decides on the organization's policy first and names the agent on every call;
0.2.x mandate calls are refused there. The bundled protocol SDK is unchanged (sdk-v03 0.6.2).

**Breaking**

- `GuardVerifier` is three methods, each naming the agent and what the proof binds (`CallAuthority`: `mandateId`
  or, with none, `policy`): `challenge({ agentDid, mandateId? })`, which may answer `{ refused }`, `verify` and
  `reportOutcome`. `challengeUnderPolicy`, `verifyUnderPolicy`, `reportOutcomeUnderPolicy`, `PolicyChallengeGrant`,
  `PolicyVerifyInput` and `PolicyReportOutcomeInput` are gone; `VerifyInput` and `ReportOutcomeInput` carry the
  mandate's id, not the mandate. `ChallengeGrant` names the `policy`.
- `ViaGuard` needs `agentDid`. One guard per agent: `mandates` chooses each call's mandate; `mandate` (with
  `compiled`) presents one on every call, for a verifier with no policy.
- No step-up: `VerifyOutcome.decision` is `allow` or `deny`. Removed: `onRechallenge`, `call`'s `stepUpId`,
  `VerifyInput.stepUpSatisfied` and `stepUpId`, `StepUpRef`, `ViaStepUpPendingError`, the proxy's `onStepUp`,
  `startViaMcpServer`'s `onStepUp` and `sendRequest`, `MiniPlatformClient.requestStepUp` and `stepUpStatus`, and
  `createTestVerifier`'s `stepUpTools`, `approveStepUp` and `onRechallenge`.
- The proxy runs one guard and presents a mandate only for a tool the policy leaves to one. `policy: false` and
  `mandateRefreshMs` are gone; `mandateFor` takes `(tool, held, preferred)`; `refreshMandates()` reads the policy
  too.
- `getMandates` returns `GuardMandate[]`.

**New**

- `policyMandates(client, did)`, the guard's `MandateSource` on the connector's `get_policy` and `get_mandate`: a
  held mandate only for a tool the policy leaves to one, on the control it names first. A `mandate_required` deny
  reads both again, and the guard presents the call once more when a mandate now fits.
- `getPolicy(client, did)`, with `AgentPolicy` and `ToolAccess`; `coveringMandate` and `mandateCoverage`, the
  ranking `pickMandate` uses.
- `VerifyOutcome.unset`: the policy's default decided (an allow so decided has `enforcement: "none"`).
- `mandateId` on `GuardCallOutcome`, `GuardCallContext` and `ViaDeniedError`: the mandate the call presented.
- `createTestVerifier` takes a `policy` (each tool `allow`, `deny` or `mandate`, and a `default`) that decides first;
  its challenge then names `TEST_POLICY`.
- Asking a person for a mandate: `getAction` (a control's limits, the connector's `get_action`), `requestMandate`
  (a guardrail under a control, or an authorization for one call ending in an hour by default), `mandateStatus`, and
  `waitForMandate` (until the person decides, the consent link expires or ten minutes pass, or an abort).
- `ViaDeniedError.request` and `GuardCallOutcome.request` on `mandate_required`: what to ask for, the controls the deny
  names, else `get_policy`'s `request` (`AgentPolicy.tools[].request`, `MandateSource.requestFor`). The proxy says it.

## 0.2.1

- The bundled protocol SDK is sdk-v03 0.6.2 (the README's Install snippet): the same API, built with
  `@peculiar/x509` 2, tsup 9 and `@sd-jwt` 0.23. The peer range stays `^0.6.1`.
- `mintNitroCa` and `buildCoseAttestation` come from its `agent/sim` entry, which now loads the
  `reflect-metadata` polyfill that x509 2 needs, so importing the SDK installs the Reflect metadata API.

## 0.2.0 — the organization's policy

Install `@humanos/via-sdk-v03` 0.6.1 with it (the Install snippet in the README): the peer range is `^0.6.1`.

**Breaking**

- `@humanos/via-sdk-v03` `^0.6.1`, up from `^0.3.1`: the guard proves a call with no mandate with `policyActionHash`
  (0.4), and builds an outcome report's params with the VIA SDK's `outcomeParams` (0.6).
- `ChallengeGrant` is `{ nonce, aud, ttl, iat }` (v0.3 §16.11), as the connector answers: `ttl` is the nonce's life in
  seconds from `iat`, in place of `ttlMs`. A `GuardVerifier` of your own answers the new shape.
- `ViaMcpProxyConfig.decorateCall` — `ctx.mandateId` is optional: a call no mandate covers runs on the
  organization's policy, and has none.
- The proxy no longer refuses a call no mandate covers on its own: it verifies it on the organization's policy
  (v0.3 §21.4), which may allow it. `policy: false` keeps the old refusal.

**New**

- A call with no mandate (v0.3 §21.4). `ViaGuard` without `mandate` (and `compiled`) verifies every call on the
  organization's policy, its proof bound to `{ policy, action, params }`, and reports outcomes there; `agentDid`
  names the agent for a credential that is not its own. `GuardVerifier` gains three optional methods for it —
  `challengeUnderPolicy`, `verifyUnderPolicy`, `reportOutcomeUnderPolicy` — which `McpGuardVerifier` implements on
  the connector's `challenge`, `verify` and `report_outcome`; a verifier without them verifies mandates only, and a
  guard with no mandate refuses it.
- The proxy picks a mandate by its action's `tools` (v0.3 §0.6.1): an action that lists the tool is an exact match,
  one that lists others never matches (Humanos would refuse the tool `tool_not_covered`).
- New deny reasons in words (`defaultPlainReason`): `tool_not_covered`, `required_param_missing`, `policy_denied`,
  `mandate_required`, `stepup_required`.
- `VerifyOutcome` carries `enforcement` and `policyDigest`; `StepUpRef` carries `trigger: "policy"` for a step-up
  the organization's approvers decide in the dashboard, whose `approveLink` is that page.
- A `mandate_required` deny may name the actions the policy needs the mandate to be under (v0.3 §21.3):
  `VerifyOutcome.under`, `ViaDeniedError.under` and, in `observe`, `GuardCallOutcome.under`. The proxy tells the
  agent to ask the person for a mandate under one of them, a call under another mandate included.
- `createTestVerifier` takes the action version's `constants` (v0.3 §0.6.1), which its rules read as
  `constants.<name>`.
- `outcomeParams` and `AgentOutcomeKind` are the VIA SDK's own, re-exported under the same names.

## 0.1.3

- The proxy declares each tool to Humanos as its server describes it, and new tools on `refresh` (HUM-609).
- Every key provider proves its key is held when it registers (`registrationProof`; v0.3 §16.5): the platform
  refuses evidence without it.
- `importActionDraft` posts to the moved route, falling back to the old one.
- The bundled protocol SDK followed sdk-v03 0.3.1 → 0.3.5 (the v0.3 event structure, datetimes per §0.6.3).

## 0.1.2

- Installable straight from this repository.
