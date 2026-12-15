/**
 * OpenAI-compatible wire types (chat completions, batches, errors) and SSE
 * framing helpers. The router speaks this surface so that any OpenAI SDK /
 * LangChain / Cursor / Cline client can point its base URL at credz.ai.
 */
import { newId } from './util.js';

export type ChatRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool' | 'function';

export interface ChatContentPart {
  type: 'text' | 'image_url' | string;
  text?: string;
  image_url?: { url: string; detail?: string } | string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatContentPart[] | null;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  function_call?: { name: string; arguments: string };
  refusal?: string | null;
}

export interface ToolCall {
  id: string;
  type: 'function' | string;
  function: { name: string; arguments: string };
}

export interface ChatTool {
  type: 'function' | string;
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ResponseFormat {
  type: 'text' | 'json_object' | 'json_schema';
  json_schema?: { name?: string; schema?: Record<string, unknown>; strict?: boolean; description?: string };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  n?: number;
  stream?: boolean;
  stream_options?: { include_usage?: boolean } | null;
  stop?: string | string[] | null;
  max_tokens?: number;
  max_completion_tokens?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  logit_bias?: Record<string, number> | null;
  user?: string;
  seed?: number;
  tools?: ChatTool[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  functions?: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>;
  function_call?: unknown;
  response_format?: ResponseFormat;
  metadata?: Record<string, string>;
  service_tier?: string;
  store?: boolean;
  [key: string]: unknown;
}

export interface ApiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletionChoice {
  index: number;
  message: {
    role: 'assistant';
    content: string | null;
    tool_calls?: ToolCall[];
    refusal?: null;
  };
  logprobs: null;
  finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'function_call' | null;
}

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  system_fingerprint: string;
  choices: ChatCompletionChoice[];
  usage: ApiUsage;
  credz?: Record<string, unknown>;
}

export interface ChatCompletionChunkChoice {
  index: number;
  delta: {
    role?: 'assistant';
    content?: string | null;
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: 'function';
      function?: { name?: string; arguments?: string };
    }>;
    refusal?: null;
  };
  logprobs: null;
  finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  system_fingerprint: string;
  choices: ChatCompletionChunkChoice[];
  usage?: ApiUsage | null;
}

export function chatCompletionId(): string {
  return newId('chatcmpl', 12);
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Build the OpenAI SSE line for a chunk (without trailing blank line). */
export function sseChunkLine(chunk: unknown): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

export const SSE_DONE = 'data: [DONE]\n\n';

export function errorBody(message: string, type: string, code: string | null = null, param: string | null = null) {
  return { error: { message, type, param, code } };
}

/** Extract a plain-text representation of a message content field. */
export function contentToText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? (p.text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Extract the concatenated prompt text from a messages array. */
export function messagesToText(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      const text = contentToText(m.content);
      const toolCalls = m.tool_calls?.map((t) => `${t.function.name}(${t.function.arguments})`).join('; ');
      const tc = toolCalls ? ` [tool_calls: ${toolCalls}]` : '';
      return `${m.role}: ${text}${tc}`;
    })
    .join('\n');
}

/** Estimate request output cap from max_tokens / max_completion_tokens. */
export function maxOutputTokensOf(req: Pick<ChatCompletionRequest, 'max_tokens' | 'max_completion_tokens'>): number | undefined {
  const v = req.max_completion_tokens ?? req.max_tokens;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

/** Batch API object shapes (subset of OpenAI's). */
export interface BatchRequestCounts {
  total: number;
  completed: number;
  failed: number;
}

export type BatchStatus = 'validating' | 'failed' | 'in_progress' | 'finalizing' | 'completed' | 'expired' | 'cancelling' | 'cancelled';

export interface BatchObject {
  id: string;
  object: 'batch';
  endpoint: string;
  input_file_id: string;
  completion_window: string;
  status: BatchStatus;
  output_file_id: string | null;
  error_file_id: string | null;
  created_at: number;
  in_progress_at: number | null;
  expires_at: number | null;
  finalizing_at: number | null;
  completed_at: number | null;
  failed_at: number | null;
  expired_at: number | null;
  cancelling_at: number | null;
  cancelled_at: number | null;
  request_counts: BatchRequestCounts;
  metadata?: Record<string, string> | null;
  errors?: { object: 'list'; data: unknown[] } | null;
}

export interface BatchLineRequest {
  custom_id: string;
  method?: string;
  url?: string;
  body: ChatCompletionRequest;
}

export interface BatchLineResult {
  id?: string;
  custom_id: string;
  response: {
    status_code: number;
    request_id: string;
    body: ChatCompletionResponse | Record<string, unknown>;
  } | null;
  error: { code?: string; message?: string } | null;
}
