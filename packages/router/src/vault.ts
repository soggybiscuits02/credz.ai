/**
 * Encrypted Session Vault — session credentials are sealed at rest with the
 * router's X25519 key pair (envelope encryption, see @credz/shared crypto).
 * The plaintext only exists in router memory while dispatching a task.
 */
import {
  generateBoxKeyPair,
  openJson,
  sealJson,
  type SealedEnvelope,
} from '@credz/shared';
import type { Store } from './store.js';

export interface SessionCredentials {
  /** OpenAI/Anthropic web session token or cloud API key or copilot ghu_ token. */
  sessionToken?: string;
  ghuToken?: string;
  apiKey?: string;
  baseUrl?: string;
  orgId?: string;
  extra?: Record<string, unknown>;
}

export class SessionVault {
  constructor(
    private readonly keyPair: { publicKey: string; privateKey: string },
    private readonly store?: Store,
  ) {}

  /** Load the vault key pair from kv storage or generate and persist one. */
  static loadOrCreate(store: Store): { vault: SessionVault; generated: boolean } {
    const pub = store.getKv('vault.publicKey');
    const priv = store.getKv('vault.privateKey');
    if (pub && priv) {
      return { vault: new SessionVault({ publicKey: pub, privateKey: priv }, store), generated: false };
    }
    const kp = generateBoxKeyPair();
    store.setKv('vault.publicKey', kp.publicKey);
    store.setKv('vault.privateKey', kp.privateKey);
    return { vault: new SessionVault(kp, store), generated: true };
  }

  seal(credentials: SessionCredentials, aad: string): string {
    const env = sealJson(credentials, this.keyPair.publicKey, aad);
    return JSON.stringify(env);
  }

  open(sealed: string, aad: string): SessionCredentials {
    const env = JSON.parse(sealed) as SealedEnvelope;
    // The AAD binds the ciphertext to its row context (e.g. `session:<id>`);
    // a blob copied to another row must fail to open here.
    if ((env.aad ?? '') !== aad) {
      throw new Error('vault: AAD mismatch — ciphertext is bound to a different context');
    }
    return openJson<SessionCredentials>(env, this.keyPair.privateKey);
  }
}
