/**
 * VERCEL AI SDK — `@humanos-ai/agent-sdk/ai-sdk`, for `generateText`, `streamText` and `ToolLoopAgent` (AI SDK 5 and
 * later), and so for Cloudflare Agents (`AIChatAgent` runs `streamText`) and OpenRouter as a provider.
 *
 * `guard(tools, service)` hands the same `ToolSet` back with each `execute` going through Humanos first (checked, run,
 * its outcome reported; refused, it throws and AI SDK gives the model the error), and declares the tools, with their
 * schemas, under `service`. MCP tools from `createMCPClient().tools()` are tools like any other. Their connection can
 * go through `via.mcp.transport` instead, which checks them there with the call proof; `guard` then leaves them be.
 *
 * Out of reach: a tool the provider runs itself (no `execute`, as a provider's web search), and an `execute` that
 * returns a stream, whose outcome is reported when it is returned, not when the stream ends.
 */
import { asSchema, type ToolSet } from 'ai';
import type { DeclaredTool } from '../mcp/declare.js';
import type { Via, ViaOptions } from '../via.js';
import { checkCall, guardTool, refusalError, runAndSettle, viaFrom } from './shared.js';

export interface AiSdkHumanos {
  via: Via;
  /** `tools`, each `execute` verified before it runs, and declared under `service`. Tools with no `execute` are left as they are. */
  guard<T extends ToolSet>(tools: T, service: string): T;
  /** The tools as Humanos is told of them: name, title, description, input and output JSON Schema. */
  describe(tools: ToolSet, service: string): Promise<DeclaredTool[]>;
}

type Execute = (input: unknown, options: unknown) => unknown;

export async function aiSdk(from?: Via | ViaOptions): Promise<AiSdkHumanos> {
  const v = await viaFrom(from);

  const describe = (tools: ToolSet, service: string): Promise<DeclaredTool[]> =>
    Promise.all(
      Object.entries(tools).map(async ([name, t]) => ({
        name,
        service,
        // `title` came with AI SDK 6: read it so the adapter builds against 5 too.
        ...((t as { title?: string }).title ? { title: (t as { title?: string }).title } : {}),
        // AI SDK 7 lets a description be a function of the call's context; only a fixed one can be declared.
        ...(typeof t.description === 'string' ? { description: t.description } : {}),
        ...(t.inputSchema ? { inputSchema: (await asSchema(t.inputSchema).jsonSchema) as Record<string, unknown> } : {}),
        ...(t.outputSchema ? { outputSchema: (await asSchema(t.outputSchema).jsonSchema) as Record<string, unknown> } : {}),
      })),
    );

  const guard = <T extends ToolSet>(tools: T, service: string): T => {
    // Described once: what is declared is what each call's digest is over (v0.4 §15.3).
    const described = describe(tools, service).catch((): DeclaredTool[] => []);
    // v0.4 §15.7.2 — refused `tool_changed`: the tool is described again from the object the developer gave, which is
    // where this adapter gets its tools, and declared. A definition that did not change is not presented again.
    const describedAgain = new Map<string, DeclaredTool>();
    const refetch = (name: string) => async () => {
      const again = (await describe({ [name]: tools[name]! } as ToolSet, service))[0];
      if (!again) return undefined;
      describedAgain.set(name, again);
      void v.tools.add([again]).catch(() => {});
      return guardTool(service, name, again);
    };
    void described.then((d) => v.tools.add(d)).catch(() => {}); // the registry warns on a failed declaration
    const guarded: Record<string, unknown> = {};
    for (const [name, t] of Object.entries(tools)) {
      const execute = t.execute as Execute | undefined;
      // No execute: the provider or the client runs it. A tool a wrapped MCP connection serves is checked there.
      if (!execute || v.mcp.checks(service, name)) {
        guarded[name] = t;
        continue;
      }
      guarded[name] = {
        ...t,
        // AI SDK hands the model a thrown error's message: a refusal throws, in the words every adapter uses.
        execute: async (input: unknown, options: unknown) => {
          const declared = describedAgain.get(name) ?? (await described).find((d) => d.name === name);
          const call = await checkCall(v, name, (input ?? {}) as Record<string, unknown>, guardTool(service, name, declared), refetch(name));
          if (!call.ok) throw refusalError(call);
          return runAndSettle(v, call.checked, () => execute(input, options));
        },
      };
    }
    return guarded as T;
  };

  return { via: v, guard, describe };
}
