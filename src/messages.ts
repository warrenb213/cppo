import * as http from 'http';
import * as https from 'https';
import { Readable, pipeline } from 'stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'zlib';

export interface MessagesReply {
  content?: Array<{ type?: string; text?: string; thinking?: string }>;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
}

/** Providers usually report output usage only at the end; partial counts are estimates. */
export class MessagesCallError extends Error {
  constructor(
    message: string,
    readonly reason: 'stalled' | 'gave up' | 'failed',
    readonly ms: number,
    public inputTokens: number,
    public outputTokens: number,
    readonly estimated: boolean
  ) { super(message); }
}

/** Keep the answer allowance; reduce only the reasoning that might overrun an MCP call. */
export function capThinkingBudget(budget: number, maxTokens: number, tokensPerSecond: number | undefined, remainingMs: number): number {
  if (tokensPerSecond === undefined || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return budget;
  const allowed = Math.floor(tokensPerSecond * Math.max(0, remainingMs - 20_000) / 1000);
  const capped = Math.min(budget, allowed - maxTokens);
  return capped < 1024 ? 0 : capped;
}

/** Node fetch has a separate five-minute header limit, too short for JSON reviews. */
async function postMessages(url: string, headers: Record<string, string>, payload: string, signal: AbortSignal): Promise<http.IncomingMessage> {
  let target = new URL(url);
  let method = 'POST';
  for (let redirects = 0; ; redirects++) {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const transport = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : undefined;
      if (!transport) { reject(new Error('Unsupported Messages API URL')); return; }
      const req = transport.request(target, { method, headers, signal }, resolve);
      req.on('error', reject);
      req.end(method === 'POST' ? payload : undefined);
    });
    if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || !response.headers.location) return response;
    response.destroy();
    if (redirects >= 20) throw new Error('Messages API unavailable: too many redirects');
    const next = new URL(response.headers.location, target);
    if (next.origin !== target.origin) {
      headers = { ...headers };
      delete headers.authorization;
      delete headers['x-api-key'];
    }
    if ([301, 302, 303].includes(response.statusCode!)) method = 'GET';
    target = next;
  }
}

function transportFailure(err: unknown, provider: string, streaming: boolean): Error {
  const error = err as NodeJS.ErrnoException & { errors?: NodeJS.ErrnoException[] };
  const detail = error?.code || error?.message || error?.errors?.map((cause) => cause.code || cause.message).filter(Boolean).join(', ') || 'unknown transport error';
  return new Error(`${provider} unavailable: ${streaming ? 'stream dropped' : 'connection failed'} (${detail})`);
}

/** Only reader failures are transport errors; provider errors thrown by the consumer keep their meaning. */
async function* readMessagesBody(stream: Readable, provider: string, streaming: boolean) {
  try {
    for await (const chunk of stream) yield chunk;
  } catch (err) { throw transportFailure(err, provider, streaming); }
}

/** One attempt, sharing the caller's overall deadline with any thinking-disabled retry. */
export async function messagesRequest(
  url: string,
  headers: Record<string, string>,
  request: Record<string, unknown>,
  provider: string,
  started: number,
  timeoutMs: number,
  idleMs = 90_000,
  signal?: AbortSignal
): Promise<MessagesReply> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let reason: 'stalled' | 'gave up' | undefined;
  const abort = (why: typeof reason) => { reason ??= why; controller.abort(); };
  const remaining = timeoutMs - (Date.now() - started);
  const overall = setTimeout(() => abort('gave up'), Math.max(0, remaining));
  let idle: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort('stalled'), idleMs);
  };
  const body: MessagesReply = { content: [], usage: {} };
  let generatedChars = 0;
  let charsAtUsage = 0;
  let response: http.IncomingMessage | undefined;
  let stream: Readable | undefined;
  let streaming = false;
  try {
    if (remaining <= 0) abort('gave up');
    const res = response = await postMessages(url, headers, JSON.stringify({ ...request, stream: true }), controller.signal)
      .catch((err) => { throw transportFailure(err, provider, false); });
    const status = res.statusCode ?? 0;
    const ok = status >= 200 && status < 300;
    streaming = res.headers['content-type']?.toLowerCase().includes('text/event-stream') ?? false;
    const encoding = res.headers['content-encoding'];
    const decompress = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate()
      : encoding === 'br' ? createBrotliDecompress() : undefined;
    stream = decompress ?? res;
    if (decompress) pipeline(res, decompress, () => { /* The body reader handles transport errors. */ });
    if (!streaming) {
      // Some gateways ignore stream:true and return an ordinary Messages response.
      stream.setEncoding('utf8');
      let json = '';
      for await (const chunk of readMessagesBody(stream, provider, false)) json += chunk;
      let reply: MessagesReply;
      try { reply = JSON.parse(json); } catch { reply = {}; }
      if (!ok) throw new Error(`${provider} answered HTTP ${status}: ${reply.error?.message ?? 'no details'}`);
      if (reply.error) throw new Error(`${provider}: ${reply.error.message ?? 'request failed'}`);
      return reply;
    }
    // Only SSE promises regular events; JSON and the wait for headers can stay quiet.
    resetIdle();
    const decoder = new TextDecoder();
    let buffer = '';
    let data: string[] = [];
    let event = '';
    let done = false;
    const dispatch = () => {
      if (!data.length && !event) return;
      resetIdle();
      const payload = data.join('\n');
      const eventName = event;
      data = []; event = '';
      if (payload === '[DONE]') { done = true; return; }
      if (!payload) return;
      let ev: {
        type?: string; index?: number; message?: MessagesReply; content_block?: NonNullable<MessagesReply['content']>[number];
        delta?: { type?: string; text?: string; thinking?: string; stop_reason?: string };
        usage?: MessagesReply['usage']; error?: { message?: string; type?: string };
      };
      try { ev = JSON.parse(payload); }
      catch { throw new Error(`${provider} unavailable: sent an invalid stream event`); }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) throw new Error(`${provider} unavailable: sent an invalid stream event`);
      const type = ev.type ?? eventName;
      if (type === 'error') {
        const retryable = ['api_error', 'overloaded_error'].includes(ev.error?.type ?? '') || !ev.error?.type;
        const statusNote = !ok ? ` answered HTTP ${status}` : retryable ? ' unavailable' : '';
        const errorType = ev.error?.type ? `${ev.error.type}: ` : '';
        throw new Error(`${provider}${statusNote}: ${errorType}${ev.error?.message ?? 'stream error'}`);
      }
      if (type === 'message_start') {
        Object.assign(body.usage!, ev.message?.usage);
        charsAtUsage = generatedChars;
      } else if (type === 'content_block_start' && ev.content_block) {
        body.content![ev.index ?? body.content!.length] = { ...ev.content_block };
        generatedChars += (ev.content_block.text?.length ?? 0) + (ev.content_block.thinking?.length ?? 0);
      } else if (type === 'content_block_delta') {
        const block = body.content![ev.index ?? 0];
        if (!block) throw new Error(`${provider} unavailable: sent a delta without a content block`);
        if (ev.delta?.type === 'text_delta') {
          block.text = (block.text ?? '') + (ev.delta.text ?? '');
          generatedChars += ev.delta.text?.length ?? 0;
        } else if (ev.delta?.type === 'thinking_delta') {
          block.thinking = (block.thinking ?? '') + (ev.delta.thinking ?? '');
          generatedChars += ev.delta.thinking?.length ?? 0;
        }
      } else if (type === 'message_delta') {
        if (ev.delta?.stop_reason) body.stop_reason = ev.delta.stop_reason;
        Object.assign(body.usage!, ev.usage);
        if (ev.usage?.output_tokens !== undefined) charsAtUsage = generatedChars;
      } else if (type === 'message_stop') done = true;
    };
    const line = (value: string) => {
      if (!value) { dispatch(); return; }
      // SSE comments are heartbeats too, even without a JSON ping event.
      if (value.startsWith(':')) { resetIdle(); return; }
      const colon = value.indexOf(':');
      const field = colon < 0 ? value : value.slice(0, colon);
      const rest = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /, '');
      if (field === 'data') data.push(rest);
      else if (field === 'event') event = rest;
    };
    for await (const chunk of readMessagesBody(stream, provider, true)) {
      // Any bytes count as activity, even before a line or event completes.
      resetIdle();
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while (!done && (nl = buffer.indexOf('\n')) >= 0) {
        line(buffer.slice(0, nl).replace(/\r$/, ''));
        buffer = buffer.slice(nl + 1);
      }
      if (done) break;
    }
    buffer += decoder.decode();
    if (!done) {
      if (buffer) line(buffer.replace(/\r$/, ''));
      dispatch();
      if (!done) throw new Error(`${provider} unavailable: stream ended before message_stop`);
    }
    if (!ok) throw new Error(`${provider} answered HTTP ${status}: no details`);
    return body;
  } catch (err) {
    const extraChars = generatedChars - charsAtUsage;
    const outputTokens = (body.usage?.output_tokens ?? 0) + Math.ceil(extraChars / 4);
    const message = reason === 'stalled' ? `no output from ${provider} for ${idleMs / 1000} s (stalled)`
      : reason === 'gave up' ? `took longer than ${Number((timeoutMs / 60_000).toFixed(2))} min (gave up)`
      : (err as Error).message;
    throw new MessagesCallError(message, reason ?? 'failed', Date.now() - started,
      body.usage?.input_tokens ?? 0, outputTokens, extraChars > 0 || body.usage?.output_tokens === undefined);
  } finally {
    clearTimeout(overall);
    clearTimeout(idle);
    signal?.removeEventListener('abort', cancel);
    // message_stop can precede EOF; do not leave a provider connection open.
    stream?.destroy();
    response?.destroy();
  }
}
