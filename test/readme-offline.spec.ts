/** The README's "Test without a platform" example, run as written (imports aside). */
import { expect, it } from 'vitest';
import { buildRule, toolDefinitionDigest } from '@humanos-ai/via-sdk';
import { ViaDeniedError, ViaGuard, softwareKey } from '../src/index.js';
import { createLimitsTestVerifier, type LimitsPolicy, type ToolDefinition } from '../src/testing.js';

it("the README's offline example allows within the limit and refuses over it", async () => {
  const pay = (args: Record<string, unknown>) => `paid ${String(args.amount)}`;
  // --- README START
  const PAY: ToolDefinition = { name: 'pay', inputSchema: { type: 'object', properties: { amount: { type: 'number' } } } };
  const policy: LimitsPolicy = {
    $id: 'urn:via:policy:test',
    type: 'VIAPolicy',
    version: 1,
    default: 'deny',
    tools: {
      'shop/pay': { effect: 'allow', digest: toolDefinitionDigest(PAY), rules: [buildRule([{ left: 'amount', operator: '<=', value: 100 }], PAY.inputSchema)] },
    },
  };
  const agentKey = await softwareKey();
  const agentDid = 'did:web:agent.test';
  const t = createLimitsTestVerifier({ policy, definitions: { 'shop/pay': PAY }, agentKey, agentDid });
  const guard = new ViaGuard({ agentKey, agentDid, verifier: t.verifier, tools: (name) => (name === 'pay' ? { key: 'shop/pay', definition: PAY } : undefined) });
  await guard.call('pay', { amount: 50 }, pay); // runs
  // --- README END
  expect(t.decisions.at(-1)).toMatchObject({ decision: 'allow' });
  const refused = guard.call('pay', { amount: 500 }, pay); // throws ViaDeniedError: rule_failed
  await expect(refused).rejects.toBeInstanceOf(ViaDeniedError);
  await expect(guard.call('pay', { amount: 500 }, pay)).rejects.toMatchObject({ reason: 'rule_failed' });
});

it('refuses to be built around a fixed mandate of another version', async () => {
  const agentKey = await softwareKey();
  const old = { specVersion: '0.3' } as never;
  expect(() => new ViaGuard({ agentKey, agentDid: 'did:web:agent.test', verifier: {} as never, mandate: old })).toThrow(/0\.4/);
});
