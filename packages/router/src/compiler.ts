/**
 * Virtual API Compiler.
 *
 * Consumer web endpoints only accept a single text box, have no system
 * prompt or function calling and silently truncate long prompts. This
 * compiler turns a standard OpenAI chat request into a provider-native
 * payload for each engine:
 *
 *  - Cloud / Copilot (OpenAI-native): pass messages + tools + response_format
 *    through untouched (`wrapper: RAW`), zero semantic loss.
 *  - Consumer web (SESSION_PROXY): compile the conversation into one prompt.
 *    When the request has a system prompt, tools, or JSON mode, wrap it in a
 *    deterministic XML schema frame (`wrapper: XML_SCHEMA_ENFORCED`) and add
 *    streaming instructions so the model emits a fenced `json` block that the
 *    router strips on the return path.
 *
 * The compiler also produces an `ExtractionPlan` describing how to unwrap
 * the streamed text back into (a) a plain string or (b) OpenAI `tool_calls`
 * JSON, so buyers see a standard chat completion.
 */
import {
  contentToText,
  type ChatCompletionRequest,
  type ChatMessage,
  type EngineKind,
} from '@credz/shared';

export type WrapperKind = 'RAW' | 'XML_SCHEMA_ENFORCED' | 'OPENAI_NATIVE';

export interface CompiledPayload {
  messages: Array<Record<string, unknown>>;
  prompt?: string;
  tools?: Array<Record<string, unknown>>;
  temperature?: number;
  maxOutputTokens?: number;
  responseFormat?: Record<string, unknown>;
  wrapper: WrapperKind;
  stream: boolean;
  /** Whether the router should strip ```json fences from the stream. */
  unwrapJsonFence: boolean;
  /** Whether the router should parse the final JSON into tool_calls. */
  expectToolCalls: boolean;
}

export interface CompileResult {
  compiled: CompiledPayload;
  /** Text form of the prompt (for token counting / canary equivalence). */
  promptText: string;
}

const TOOL_CALL_SPEC_INSTRUCTIONS = `When the appropriate action is to call a tool, respond with ONLY a JSON object of this exact shape:
{"tool_calls":[{"name":"<tool_name>","arguments":{...}}]}
You may return multiple entries in "tool_calls" if several calls are needed. Do not write prose around the JSON.`;

function messagesToTranscript(messages: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const text = contentToText(m.content);
    switch (m.role) {
      case 'system':
      case 'developer':
        lines.push(`SYSTEM INSTRUCTIONS:\n${text}`);
        break;
      case 'user':
        lines.push(`USER:\n${text}`);
        break;
      case 'assistant': {
        const tc = m.tool_calls?.length
          ? `\nASSISTANT_TOOL_CALLS: ${JSON.stringify(m.tool_calls.map((t) => ({ name: t.function.name, arguments: t.function.arguments })))}`
          : '';
        lines.push(`ASSISTANT:\n${text}${tc}`);
        break;
      }
      case 'tool':
      case 'function':
        lines.push(`TOOL RESULT (${m.name ?? m.tool_call_id ?? 'tool'}):\n${text}`);
        break;
      default:
        lines.push(`${String(m.role).toUpperCase()}:\n${text}`);
    }
  }
  return lines.join('\n\n');
}

function buildXmlSchemaPrompt(args: {
  task: string;
  schema?: unknown;
  tools?: ChatCompletionRequest['tools'];
}): string {
  const parts: string[] = [];
  parts.push(
    `You are completing a structured data task. Follow every instruction exactly. Respond with a single fenced code block tagged json (\\\`\\\`\\\`json ... \\\`\\\`\\\`) containing ONLY the result. Do not include any prose before or after the code block.`,
  );
  if (args.schema) {
    parts.push(`Required output JSON schema:\n<schema>\n${JSON.stringify(args.schema)}\n</schema>`);
  }
  if (args.tools?.length) {
    const fnDefs = args.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));
    parts.push(`Available functions:\n<functions>\n${JSON.stringify(fnDefs)}\n</functions>\n${TOOL_CALL_SPEC_INSTRUCTIONS}`);
  }
  parts.push(`Task input:\n<input>\n${args.task}\n</input>`);
  return parts.join('\n\n');
}

function schemaForRequest(req: ChatCompletionRequest): unknown | undefined {
  const rf = req.response_format;
  if (rf?.type === 'json_schema') return rf.json_schema?.schema ?? { type: 'object' };
  if (rf?.type === 'json_object') return { type: 'object' };
  return undefined;
}

/** Does the engine natively support OpenAI tools / system prompts? */
function isOpenAiNative(engine: EngineKind): boolean {
  return engine === 'cloud' || engine === 'copilot' || engine === 'local' || engine === 'ptu';
}

export function compileRequest(req: ChatCompletionRequest, opts: { engine: EngineKind; defaultMaxOutputTokens?: number }): CompileResult {
  const { engine } = opts;
  const wantsJson = req.response_format?.type === 'json_object' || req.response_format?.type === 'json_schema';
  const hasTools = Array.isArray(req.tools) && req.tools.length > 0;
  const maxOutputTokens = req.max_completion_tokens ?? req.max_tokens ?? opts.defaultMaxOutputTokens;
  const stream = req.stream !== false;

  if (isOpenAiNative(engine)) {
    const messages = req.messages.map((m) => {
      const out: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.name) out.name = m.name;
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      return out;
    });
    const promptText = messages.map((m) => (typeof m.content === 'string' ? m.content : contentToText(m.content as ChatMessage['content']))).join('\n');
    return {
      compiled: {
        messages,
        ...(promptText ? { prompt: promptText } : {}),
        ...(hasTools ? { tools: req.tools as unknown as Array<Record<string, unknown>> } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(req.response_format ? { responseFormat: req.response_format as unknown as Record<string, unknown> } : {}),
        wrapper: 'RAW',
        stream,
        unwrapJsonFence: false,
        expectToolCalls: false,
      },
      promptText,
    };
  }

  // Consumer web path: single prompt box → compile.
  const transcript = messagesToTranscript(req.messages);
  if (!wantsJson && !hasTools) {
    return {
      compiled: {
        messages: [],
        prompt: transcript,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        wrapper: 'RAW',
        stream,
        unwrapJsonFence: false,
        expectToolCalls: false,
      },
      promptText: transcript,
    };
  }
  const prompt = buildXmlSchemaPrompt({ task: transcript, schema: schemaForRequest(req), tools: req.tools });
  return {
    compiled: {
      messages: [],
      prompt,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      wrapper: 'XML_SCHEMA_ENFORCED',
      stream,
      unwrapJsonFence: true,
      expectToolCalls: hasTools,
    },
    promptText: prompt,
  };
}

/**
 * Result of parsing a compiled/streamed completion back to OpenAI shape.
 */
export interface ParsedCompletion {
  content: string | null;
  toolCalls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter';
  /** JSON parsed from the completion when the request asked for JSON. */
  json?: unknown;
}

/** Strip an outer ```json fence (tolerating partial/leading whitespace). */
export function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fence = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fence) return fence[1].trim();
  return trimmed;
}

function tryParseJson(text: string): unknown | null {
  const cleaned = stripJsonFence(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Convert raw model text into the final OpenAI-shaped completion. */
export function finalizeCompletion(args: {
  rawText: string;
  compiled: CompiledPayload;
  wantsTools: boolean;
  wantsJson: boolean;
  hitMaxTokens?: boolean;
}): ParsedCompletion {
  const { rawText, compiled, wantsTools, wantsJson } = args;
  const finish = (fr: ParsedCompletion['finishReason']): ParsedCompletion['finishReason'] => (args.hitMaxTokens ? 'length' : fr);

  if (wantsTools) {
    const parsed = tryParseJson(rawText) as { tool_calls?: Array<{ name?: string; arguments?: unknown }> } | null;
    if (parsed && Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) {
      const toolCalls = parsed.tool_calls.map((tc, i) => ({
        id: `call_${Date.now().toString(36)}_${i}`,
        type: 'function' as const,
        function: {
          name: String(tc.name ?? ''),
          arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
        },
      }));
      return { content: null, toolCalls, finishReason: finish('tool_calls') };
    }
    // Model answered in prose despite tool instructions: return as content.
    return { content: rawText, finishReason: finish('stop') };
  }

  if (wantsJson) {
    return { content: stripJsonFence(rawText), finishReason: finish('stop') };
  }

  if (compiled.unwrapJsonFence) {
    return { content: stripJsonFence(rawText), finishReason: finish('stop') };
  }
  return { content: rawText, finishReason: finish('stop') };
}
