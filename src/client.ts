/**
 * The agent-side platform client — `@humanos-ai/agent-sdk`'s HTTP transport: join
 * (actor genesis), revocation, actor lifecycle ops (rotate/renew), and chain reads.
 *
 * The agent's private key lives in its KEY PROVIDER and never crosses the wire —
 * the platform sees public JWKs, signed evidence, and per-call PoPs only (§16.6).
 * The HTTP surface here is the mini-platform's today; the real Humanos endpoints
 * (P-A…P-E) drop in behind the same methods.
 */
import type { BoundKey, ChainAudit, ViaActorSubject, ViaEvent } from './sdk.js';

/**
 * The mini-platform's (agent2) stored copy of an actor. agent2 prototypes the SIGNED-COPY design,
 * which left v0.3 for v0.4 on 2026-10-01; this types what that mock returns, not a v0.3 artifact.
 */
export interface MockActorCopy {
  subject: ViaActorSubject;
  chain: { genesisEvent: string; headEvent: string; sequence: number };
  supersedes: string | null;
  validFrom: string;
  validUntil?: string;
}
import type { ViaAgentKey } from './key-provider.js';

export interface JoinResult {
  bound: BoundKey;
  did: string;
  keyId: string;
  granted: { assurance: string; binding: string };
  degradedFrom?: string;
  snapshot: MockActorCopy;
}

export class MiniPlatformClient {
  constructor(private readonly base: string) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(`platform ${path}: ${data.error ?? res.status}`);
    return data;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.base}${path}`);
    return (await res.json()) as T;
  }

  /**
   * §16.5 / v0.3 — join the platform: request a challenge, produce evidence from
   * the key PROVIDER, submit it. Registration IS actor genesis: the platform
   * verifies, grants (or degrades) the rung, mints the DID, writes
   * `ACTOR_REGISTERED`, and returns the first snapshot.
   */
  async join(name: string, key: ViaAgentKey): Promise<JoinResult> {
    // `aud` is the DID the key's proof names (§16.5); a platform that predates it sends none.
    const { regNonce, aud = '' } = await this.post<{ regNonce: string; aud?: string }>('/api/register-challenge', {});
    const evidence = await key.evidence(regNonce, aud);
    // `cnf` rides alongside: ConfinementEvidence proves where a key lives, it does not carry
    // the key. For attestation the platform re-derives it from the document and cross-checks.
    return this.post('/api/join', { name, cnf: { jwk: key.publicJwk }, evidence, regNonce });
  }

  revoke(mandateId: string, reason: string): Promise<{ revoked: string }> {
    return this.post('/api/revoke', { mandateId, reason });
  }

  // ── v0.3 actor lifecycle (agent-side self-service) ─────────────────────────

  /** The actor's current snapshot + chain (what the dashboard also reads). */
  actor(did: string): Promise<{ snapshot: MockActorCopy; chain: ViaEvent[] }> {
    return this.get(`/api/actor/${encodeURIComponent(did)}`);
  }

  /** The audit primitive over HTTP: signatures + re-fold-and-diff. */
  actorAudit(did: string): Promise<{ ok: boolean; fold: { ok: boolean; reason?: string } }> {
    return this.get(`/api/actor/audit/${encodeURIComponent(did)}`);
  }

  /**
   * D7 rotation, agent-side: the agent mints a fresh key in ITS provider,
   * proves it with fresh §16.5 evidence, and the platform links the succession.
   * The mandate does not change — that is the point.
   */
  async rotateKey(did: string, newKey: ViaAgentKey): Promise<{ keyId: string; predecessorId: string }> {
    const { regNonce, aud = '' } = await this.post<{ regNonce: string; aud?: string }>('/api/register-challenge', {});
    const evidence = await newKey.evidence(regNonce, aud);
    return this.post('/api/actor/rotate', { did, evidence, regNonce });
  }

  /** Fresh attestation evidence for one key — updates the pointer + `verifiedAt`. */
  renewAttestation(did: string, keyId: string): Promise<{ ok: true }> {
    return this.post('/api/actor/attest-renew', { did, keyId });
  }

  // ── chain reads ────────────────────────────────────────────────────────────

  chain(mandateId: string): Promise<{ chain: ViaEvent[] }> {
    return this.get(`/api/chain/${encodeURIComponent(mandateId)}`);
  }

  audit(mandateId: string): Promise<ChainAudit> {
    return this.get(`/api/audit/${encodeURIComponent(mandateId)}`);
  }
}
