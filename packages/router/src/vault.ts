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

  /**
   * Build a vault from an externally supplied key pair. This is the
   * KMS/HSM injection point: the operator loads the X25519 key pair from
   * their key manager and passes it in via `RouterConfig.vaultKey` (or
   * `CREDZ_VAULT_PUBLIC_KEY` / `CREDZ_VAULT_PRIVATE_KEY`); the private key
   * never needs to touch the store's kv table.
   */
  static fromKeyPair(keyPair: { publicKey: string; privateKey: string }, store?: Store): SessionVault {
    if (!keyPair.publicKey || !keyPair.privateKey) {
      throw new Error('vault: key pair requires both publicKey and privateKey');
    }
    return new SessionVault(keyPair, store);
  }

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
