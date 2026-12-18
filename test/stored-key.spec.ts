import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRegChallengeStore, registerAgentKey, registerChallenge } from '@humanos-ai/via-sdk';
import { ViaGuard } from '../src/guard.js';
import { softwareKeyFromJson, storedSoftwareKey } from '../src/key-provider.js';
import type { ViaMandateCredential } from '../src/sdk.js';
import { policyVerifier } from './harness/connector.js';

const file = () => join(mkdtempSync(join(tmpdir(), 'via-key-')), 'key.json');

describe('storedSoftwareKey — a key that survives the process', () => {
  it('mints once, then loads the same key; the DID persists; the file is owner-only', async () => {
    const f = file();
    const a = await storedSoftwareKey(f);
    expect(a.minted).toBe(true);
    expect(a.did).toBeUndefined();
    a.save('did:web:humanos.tech:agent:x');
    expect(statSync(f).mode & 0o777).toBe(0o600);

    const b = await storedSoftwareKey(f);
    expect(b.minted).toBe(false);
    expect(b.publicJwk).toEqual(a.publicJwk);
    expect(b.did).toBe('did:web:humanos.tech:agent:x');
    expect(b.publicJwk).not.toHaveProperty('d');
  });

  it('keeps the file format agent-kit already wrote: { privateJwk, publicJwk, did? }', async () => {
    const f = file();
    const key = await storedSoftwareKey(f);
    key.save('did:web:humanos.tech:agent:y');
    const stored = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['did', 'privateJwk', 'publicJwk']);
  });

  it('its proofs verify: a reloaded key signs calls a verifier accepts', async () => {
    const f = file();
    await storedSoftwareKey(f);
    const key = await storedSoftwareKey(f);
    const mandate = { id: 'urn:uuid:stored-key-mandate', specVersion: '0.4' } as ViaMandateCredential;
    const t = policyVerifier({ agentKey: key, tools: { ping: 'mandate' }, mandates: [mandate.id] });
    const guard = new ViaGuard({ mandate, agentKey: key, agentDid: 'did:web:humanos.tech:agent:x', verifier: t.verifier });
    expect((await guard.call('ping', {}, () => 'pong')).decision).toBe('allow');
    expect(t.outcomes).toHaveLength(1); // the outcome report carries a proof too
  });

  // v0.3 §16.5: a key the agent holds proves it is held, and earns the lowest rung for it.
  it('proves it is held, and the protocol SDK registers it at pop/self', async () => {
    const key = await storedSoftwareKey(file());
    expect([key.claimedAssurance, key.claimedBinding]).toEqual(['pop', 'self']);
    const store = createRegChallengeStore();
    const { regNonce } = await registerChallenge({ store });
    const aud = 'did:web:humanos.tech';
    const res = await registerAgentKey(
      { cnf: { jwk: key.publicJwk }, evidence: await key.evidence(regNonce, aud), regNonce },
      { store, audience: aud },
    );
    expect(res.ok && [res.assurance, res.binding]).toEqual(['pop', 'self']);
  });
});

describe('softwareKeyFromJson — the key file content, for an agent with no disk', () => {
  it('is the stored key: same public key, same DID, and save keeps a DID for the process only', async () => {
    const f = file();
    const stored = await storedSoftwareKey(f);
    stored.save('did:web:humanos.tech:agent:x');
    const json = readFileSync(f, 'utf8');
    const k = softwareKeyFromJson(json);
    expect(k.publicJwk).toEqual(stored.publicJwk);
    expect(k.did).toBe('did:web:humanos.tech:agent:x');
    expect(k.minted).toBe(false);
    k.save('did:web:humanos.tech:agent:y');
    expect(k.did).toBe('did:web:humanos.tech:agent:y');
    expect(readFileSync(f, 'utf8')).toBe(json);
  });

  it('refuses content with no key in it', () => {
    expect(() => softwareKeyFromJson('{"did":"did:web:humanos.tech:agent:x"}')).toThrow(/privateJwk and publicJwk/);
  });
});
