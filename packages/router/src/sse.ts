/**
 * Streaming helpers: on-the-fly markdown fence stripping for
 * XML-wrapped consumer responses, and OpenAI SSE chunk factories.
 */

/**
 * Removes a leading ```json (or ```) fence and its trailing ``` from a text
 * stream without buffering the entire response. It holds back only the
 * minimum prefix needed to decide whether a fence exists.
 */
export class FenceStripper {
  private buffer = '';
  private state: 'start' | 'streaming' | 'done' = 'start';
  private tail = '';
  private enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  push(chunk: string): string {
    if (!this.enabled) return chunk;
    if (this.state === 'done') return '';
    if (this.state === 'start') {
      this.buffer += chunk;
      const trimmedStart = this.buffer.replace(/^\s+/, '');
      if (trimmedStart.length === 0) return '';
      // Need at least 3 non-space chars to decide whether a ``` fence is coming.
      if (trimmedStart.length < 3 && '```'.startsWith(trimmedStart)) return '';
      if (trimmedStart.startsWith('```')) {
        const nl = trimmedStart.indexOf('\n');
        if (nl === -1) {
          // Could be "```json" still arriving; hold at most 16 chars.
          if (trimmedStart.length < 16) return '';
          // No newline: treat as plain text (strip the fence marker itself)
          this.buffer = trimmedStart.slice(3).replace(/^json/i, '');
        } else {
          const header = trimmedStart.slice(0, nl).replace(/`/g, '').trim().toLowerCase();
          if (header === '' || header === 'json') {
            this.buffer = trimmedStart.slice(nl + 1);
          } else {
            this.buffer = trimmedStart;
          }
        }
      }
      this.state = 'streaming';
      const out = this.buffer;
      this.buffer = '';
      return this.emitStreaming(out);
    }
    return this.emitStreaming(chunk);
  }

  private emitStreaming(text: string): string {
    const combined = this.tail + text;
    // Hold back up to 4 chars to detect a trailing ```
    if (combined.length <= 4) {
      this.tail = combined;
      return '';
    }
    const hold = combined.slice(-4);
    let emit = combined.slice(0, -4);
    this.tail = hold;
    // If the emitted part ends with a fence that started earlier, remove it.
    return emit;
  }

  /** Flush remaining text at end of stream (removing trailing fence). */
  end(): string {
    if (!this.enabled) return '';
    if (this.state === 'start') {
      // Entire response was tiny; treat buffered content as plain text.
      const out = this.buffer.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
      this.buffer = '';
      this.state = 'done';
      return out;
    }
    if (this.state === 'done') return '';
    this.state = 'done';
    const rest = (this.tail + '').replace(/\n?```\s*$/i, '');
    this.tail = '';
    return rest;
  }
}

/** Create an OpenAI SSE parser-friendly chunk object for text deltas. */
export function makeDeltaChunk(args: { id: string; created: number; model: string; content?: string | null; finishReason?: string | null; role?: 'assistant' }): Record<string, unknown> {
  return {
    id: args.id,
    object: 'chat.completion.chunk',
    created: args.created,
    model: args.model,
    system_fingerprint: 'credz-router-v1',
    choices: [
      {
        index: 0,
        delta: {
          ...(args.role ? { role: args.role } : {}),
          ...(args.content !== undefined ? { content: args.content } : {}),
        },
        logprobs: null,
        finish_reason: args.finishReason ?? null,
      },
    ],
  };
}

export function makeToolCallsChunk(args: { id: string; created: number; model: string; toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }): Record<string, unknown> {
  return {
    id: args.id,
    object: 'chat.completion.chunk',
    created: args.created,
    model: args.model,
    system_fingerprint: 'credz-router-v1',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: args.toolCalls.map((tc, i) => ({
            index: i,
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.function.name, arguments: tc.function.arguments },
          })),
        },
        logprobs: null,
        finish_reason: null,
      },
    ],
  };
}

export function makeFinishChunk(args: { id: string; created: number; model: string; finishReason: string }): Record<string, unknown> {
  return {
    id: args.id,
    object: 'chat.completion.chunk',
    created: args.created,
    model: args.model,
    system_fingerprint: 'credz-router-v1',
    choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: args.finishReason }],
  };
}

export function makeUsageChunk(args: { id: string; created: number; model: string; promptTokens: number; completionTokens: number }): Record<string, unknown> {
  return {
    id: args.id,
    object: 'chat.completion.chunk',
    created: args.created,
    model: args.model,
    system_fingerprint: 'credz-router-v1',
    choices: [],
    usage: {
      prompt_tokens: args.promptTokens,
      completion_tokens: args.completionTokens,
      total_tokens: args.promptTokens + args.completionTokens,
    },
  };
}
