/**
 * Constrained decoding (XGrammar / Outlines / vLLM guided_json) support.
 *
 * Two responsibilities:
 *  1. `validateJsonSchema` — a dependency-free, spec-faithful subset validator
 *     for the JSON Schema features buyers use in `response_format: json_schema`
 *     (type, required, properties, additionalProperties, items, enum, const,
 *     numeric/string/array bounds, pattern, oneOf/anyOf/allOf). Used to assert
 *     100% schema validity of grammar-constrained drafts and canary answers.
 *  2. `buildGuidedDecoding` — translates a buyer JSON Schema / function-tool
 *     definition into the vendor-native guided-decoding request fields
 *     (`guided_json` for vLLM, `response_format: json_schema` for OpenAI,
 *     `grm`/XGrammar FSM descriptor) so engines can enforce the grammar at
 *     token-mask level (0% malformed JSON) rather than post-hoc repair.
 */
import type { ChatCompletionRequest, ChatTool } from './openai.js';

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema | JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  nullable?: boolean;
  format?: string;
  [k: string]: unknown;
}

function typeOfValue(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v; // string | boolean | object
}

function matchesType(v: unknown, type: string): boolean {
  if (type === 'null') return v === null;
  if (type === 'array') return Array.isArray(v);
  if (type === 'object') return typeof v === 'object' && v !== null && !Array.isArray(v);
  if (type === 'integer') return typeof v === 'number' && Number.isInteger(v);
  if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (type === 'string') return typeof v === 'string';
  if (type === 'boolean') return typeof v === 'boolean';
  return true;
}

export function validateJsonSchema(value: unknown, schema: JsonSchema | boolean, path = '$'): SchemaValidationResult {
  const errors: string[] = [];
  const push = (msg: string) => {
    if (errors.length < 25) errors.push(`${path}: ${msg}`);
  };

  if (schema === true || schema === undefined) return { valid: true, errors };
  if (schema === false) return { valid: false, errors: [`${path}: schema is false (no value allowed)`] };

  if (schema.nullable === true && value === null) return { valid: true, errors };

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      push(`expected type ${types.join('|')}, got ${typeOfValue(value)}`);
      return { valid: false, errors };
    }
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) push(`must equal const ${JSON.stringify(schema.const)}`);
  if (schema.enum !== undefined && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) push(`must be one of ${JSON.stringify(schema.enum)}`);

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) push(`must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) push(`must be <= ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) push(`must be > ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) push(`must be < ${schema.exclusiveMaximum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) push(`length ${value.length} < minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) push(`length ${value.length} > maxLength ${schema.maxLength}`);
    if (schema.pattern !== undefined) {
      try {
        if (!new RegExp(schema.pattern).test(value)) push(`does not match pattern ${schema.pattern}`);
      } catch {
        /* invalid pattern in buyer schema: ignore pattern check */
      }
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) push(`array has ${value.length} items < minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) push(`array has ${value.length} items > maxItems ${schema.maxItems}`);
    if (schema.uniqueItems === true) {
      const seen = new Set(value.map((v) => JSON.stringify(v)));
      if (seen.size !== value.length) push('array items must be unique');
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        schema.items.forEach((s, i) => {
          if (i < value.length) {
            const r = validateJsonSchema(value[i], s, `${path}[${i}]`);
            errors.push(...r.errors);
          }
        });
      } else {
        value.forEach((item, i) => {
          const r = validateJsonSchema(item, schema.items as JsonSchema, `${path}[${i}]`);
          errors.push(...r.errors);
        });
      }
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const req of schema.required ?? []) {
      if (!(req in obj) || obj[req] === undefined) push(`missing required property "${req}"`);
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (k in props) {
        const r = validateJsonSchema(v, props[k], `${path}.${k}`);
        errors.push(...r.errors);
      } else if (schema.additionalProperties === false) {
        push(`additional property "${k}" is not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const r = validateJsonSchema(v, schema.additionalProperties, `${path}.${k}`);
        errors.push(...r.errors);
      }
    }
  }
  if (schema.allOf) for (const s of schema.allOf) errors.push(...validateJsonSchema(value, s, path).errors);
  if (schema.anyOf) {
    const ok = schema.anyOf.some((s) => validateJsonSchema(value, s, path).valid);
    if (!ok) push('must match at least one schema in anyOf');
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((s) => validateJsonSchema(value, s, path).valid).length;
    if (matches !== 1) push(`must match exactly one schema in oneOf (matched ${matches})`);
  }
  return { valid: errors.length === 0, errors };
}

/** Try to parse text as JSON and validate against a schema; reports parse errors distinctly. */
export function validateJsonText(text: string, schema?: JsonSchema): SchemaValidationResult & { parsed?: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { valid: false, errors: [`invalid JSON: ${(err as Error).message}`] };
  }
  if (!schema) return { valid: true, errors: [], parsed };
  const r = validateJsonSchema(parsed, schema);
  return { ...r, parsed };
}

/**
 * Extract the JSON Schema a chat request asks the model to conform to:
 *   - `response_format: {type:'json_schema', json_schema:{schema}}`
 *   - `response_format: {type:'json_object'}` → any JSON object
 *   - tools[0].function.parameters (when tool_choice is forced/single tool)
 */
export function schemaFromRequest(req: Pick<ChatCompletionRequest, 'response_format' | 'tools' | 'tool_choice'>): { schema?: JsonSchema; kind: 'json_schema' | 'json_object' | 'tool' | 'none'; name?: string } {
  const rf = req.response_format as { type?: string; json_schema?: { name?: string; schema?: JsonSchema } } | undefined;
  if (rf?.type === 'json_schema' && rf.json_schema?.schema) {
    return { schema: rf.json_schema.schema, kind: 'json_schema', ...(rf.json_schema.name ? { name: rf.json_schema.name } : {}) };
  }
  if (rf?.type === 'json_object') {
    return { schema: { type: 'object' }, kind: 'json_object' };
  }
  if (Array.isArray(req.tools) && req.tools.length === 1) {
    const fn = req.tools[0]?.function as { name?: string; parameters?: JsonSchema } | undefined;
    if (fn?.parameters) return { schema: fn.parameters, kind: 'tool', ...(fn.name ? { name: fn.name } : {}) };
  }
  return { kind: 'none' };
}

/**
 * Build the vendor-native guided-decoding fields for an engine.
 *
 * vLLM / SGLang: `guided_json` (XGrammar backend) — token masking enforces the
 * grammar at sampling time, so malformed JSON is impossible.
 * OpenAI-compatible: `response_format: {type:'json_schema', json_schema:{...strict:true}}`.
 */
export function buildGuidedDecoding(args: { schema?: JsonSchema; name?: string; target: 'vllm' | 'openai' | 'anthropic' }): Record<string, unknown> {
  const { schema, name = 'response', target } = args;
  if (!schema) return {};
  if (target === 'vllm') {
    return { guided_json: schema, guided_decoding_backend: 'xgrammar' };
  }
  if (target === 'openai') {
    return { response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } } };
  }
  // Anthropic: tool-input schema is the closest native constrained-decoding surface.
  return {
    tools: [{ name, description: 'Return the structured response.', input_schema: schema }],
    tool_choice: { type: 'tool', name },
  };
}

/**
 * Compile a tool schema / response format into a compact grammar descriptor
 * for local FSM engines. This is the metadata a node-side engine uses to
 * request XGrammar encoding from vLLM; we don't emit raw GBNF (the vLLM
 * server compiles it) but validate that the schema is grammar-compilable.
 */
export function compileGrammarDescriptor(schema: JsonSchema): { backend: 'xgrammar'; schema: JsonSchema; fingerprint: string; compilable: boolean; errors: string[] } {
  const errors: string[] = [];
  const walk = (s: unknown, path: string): void => {
    if (typeof s !== 'object' || s === null) return;
    const node = s as JsonSchema;
    const t = node.type;
    const types = Array.isArray(t) ? t : t ? [t] : [];
    for (const ty of types) {
      if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(ty)) errors.push(`${path}: unsupported type ${ty}`);
    }
    if (node.type === undefined && !node.anyOf && !node.oneOf && !node.enum && !node.const) errors.push(`${path}: schema node has no type constraint`);
    if (node.pattern !== undefined) {
      try {
        new RegExp(node.pattern);
      } catch {
        errors.push(`${path}: invalid pattern`);
      }
    }
    if (node.properties) for (const [k, v] of Object.entries(node.properties)) walk(v, `${path}.${k}`);
    if (node.items && !Array.isArray(node.items)) walk(node.items, `${path}[]`);
    if (typeof node.additionalProperties === 'object') walk(node.additionalProperties, `${path}.*`);
    for (const [i, s2] of (node.anyOf ?? []).entries()) walk(s2, `${path}.anyOf[${i}]`);
    for (const [i, s2] of (node.oneOf ?? []).entries()) walk(s2, `${path}.oneOf[${i}]`);
    for (const [i, s2] of (node.allOf ?? []).entries()) walk(s2, `${path}.allOf[${i}]`);
  };
  walk(schema, '$');
  // Stable fingerprint of the normalized schema (for logs / cache keys).
  const fnv = (str: string): string => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  return { backend: 'xgrammar', schema, fingerprint: fnv(JSON.stringify(schema)), compilable: errors.length === 0, errors };
}

export type { JsonSchema };
export type FunctionTool = ChatTool;
