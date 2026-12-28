/**
 * Model registry: canonical model IDs, aliases and official retail pricing
 * (USD per 1M tokens) used for buyer discounting and unit economics.
 *
 * Prices are the official Anthropic/OpenAI/GitHub list prices at time of
 * writing; they are configuration, not protocol invariants — override via
 * router config when they change.
 */

export type ModelEngineKind = 'openai_web' | 'anthropic_web' | 'copilot' | 'cloud' | 'local' | 'byok';

export interface ModelSpec {
  /** Canonical model id exposed to buyers. */
  id: string;
  /** Human provider name. */
  provider: 'openai' | 'anthropic' | 'copilot' | 'meta' | 'deepseek' | 'qwen';
  /** Retail input price USD / 1M tokens. */
  inputPerM: number;
  /** Retail output price USD / 1M tokens. */
  outputPerM: number;
  /** Provider-side context window in tokens. */
  contextWindow: number;
  /** Engines that can serve this model. */
  engines: ModelEngineKind[];
  /** Aliases buyers may use. */
  aliases: string[];
}

export const MODEL_REGISTRY: ModelSpec[] = [
  {
    id: 'claude-3-5-sonnet',
    provider: 'anthropic',
    inputPerM: 3.0,
    outputPerM: 15.0,
    contextWindow: 200_000,
    engines: ['anthropic_web', 'copilot', 'cloud'],
    aliases: ['claude-3.5-sonnet', 'claude-3-5-sonnet-latest', 'claude-3-5-sonnet-20241022', 'claude-sonnet-3.5'],
  },
  {
    id: 'claude-3-5-haiku',
    provider: 'anthropic',
    inputPerM: 0.8,
    outputPerM: 4.0,
    contextWindow: 200_000,
    engines: ['anthropic_web', 'cloud'],
    aliases: ['claude-3.5-haiku', 'claude-3-5-haiku-latest'],
  },
  {
    id: 'gpt-4o',
    provider: 'openai',
    inputPerM: 2.5,
    outputPerM: 10.0,
    contextWindow: 128_000,
    engines: ['openai_web', 'copilot', 'cloud'],
    aliases: ['gpt-4o-2024-08-06', 'gpt-4o-latest'],
  },
  {
    id: 'gpt-4o-mini',
    provider: 'openai',
    inputPerM: 0.15,
    outputPerM: 0.6,
    contextWindow: 128_000,
    engines: ['openai_web', 'cloud'],
    aliases: ['gpt-4o-mini-2024-07-18'],
  },
  {
    id: 'o3-mini',
    provider: 'openai',
    inputPerM: 1.1,
    outputPerM: 4.4,
    contextWindow: 128_000,
    engines: ['openai_web', 'copilot', 'cloud'],
    aliases: ['o3-mini-2025-01-31'],
  },
  {
    id: 'llama-3.3-70b',
    provider: 'meta',
    inputPerM: 0.0,
    outputPerM: 0.0,
    contextWindow: 128_000,
    engines: ['local', 'cloud'],
    aliases: ['llama-3.3-70b-instruct', 'llama3.3-70b'],
  },
  {
    id: 'deepseek-r1',
    provider: 'deepseek',
    inputPerM: 0.0,
    outputPerM: 0.0,
    contextWindow: 128_000,
    engines: ['local', 'cloud'],
    aliases: ['deepseek-r1-distill', 'deepseek-r1:70b'],
  },
  {
    id: 'qwen-2.5-coder',
    provider: 'qwen',
    inputPerM: 0.0,
    outputPerM: 0.0,
    contextWindow: 128_000,
    engines: ['local', 'cloud'],
    aliases: ['qwen2.5-coder-32b', 'qwen-2.5-coder-32b'],
  },
];

const BY_ID = new Map<string, ModelSpec>();
for (const spec of MODEL_REGISTRY) {
  BY_ID.set(spec.id.toLowerCase(), spec);
  for (const a of spec.aliases) BY_ID.set(a.toLowerCase(), spec);
}

/** Resolve a buyer-supplied model name to its canonical spec; null if unknown. */
export function resolveModel(name: string): ModelSpec | null {
  const direct = BY_ID.get(name.trim().toLowerCase());
  if (direct) return direct;
  // strip provider prefixes like "openai/gpt-4o" or "anthropic:claude-..."
  const stripped = name.toLowerCase().replace(/^[a-z0-9_-]+\//, '').replace(/^[a-z0-9_-]+:/, '');
  return BY_ID.get(stripped) ?? null;
}

export function canonicalModelId(name: string): string {
  return resolveModel(name)?.id ?? name;
}

export function isLocalModel(spec: ModelSpec): boolean {
  return spec.engines.length === 1 && spec.engines[0] === 'local';
}

export function modelListForApi(): Array<{ id: string; object: 'model'; created: number; owned_by: string }> {
  return MODEL_REGISTRY.map((m) => ({
    id: m.id,
    object: 'model' as const,
    created: 1_700_000_000,
    owned_by: m.provider,
  }));
}
