// Local provider: any OpenAI-compatible server on your own machine or LAN (Unsloth's OpenAI-compatible
// server, vLLM, llama.cpp's server, Ollama's /v1, LM Studio, text-generation-inference...). Same wire
// format as OpenRouter, minus everything OpenRouter-specific: no model catalog, no provider routing,
// no fallbacks, no cost reporting. The base URL, optional API key and model name come from Settings.
//
// - Streams responses (text, reasoning and tool-call deltas) like the OpenRouter session does.
// - Sends only plain OpenAI parameters, so servers that reject unknown fields don't 400.
// - Keeps the context trimming: local models often have small context windows (8k-32k).

import { settings } from '../config';
import { LlmError, type ChatSession, type Provider, type SessionOptions, type ToolCall, type ToolResult, type TurnResult } from './types';

type Role = 'system' | 'user' | 'assistant' | 'tool';
interface ChatMessage {
    role: Role;
    content: string | null;
    tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    tool_call_id?: string;
    /** Reasoning state some models need back on the next request to continue a tool-calling chain. */
    reasoning_details?: unknown[];
    reasoning?: string;
}

const KEEP_RECENT_TOOL_RESULTS = 6;
const CHARS_PER_TOKEN = 3.5;

/** Base URL without a trailing slash, e.g. 'http://localhost:8000/v1'. Env fallback: LOCAL_BASE_URL. */
export function localBaseUrl(): string {
    return (settings.localBaseUrl || process.env.LOCAL_BASE_URL || '').replace(/\/+$/, '');
}

/** API key for the local server, if any. Env fallback: LOCAL_API_KEY. */
export function localApiKey(): string {
    return settings.localApiKey || process.env.LOCAL_API_KEY || '';
}

function authHeaders(): Record<string, string> {
    const key = localApiKey();
    return key ? { Authorization: `Bearer ${key}` } : {};
}

/** Map an HTTP error from the local server to something the agent loop can act on. */
async function errorFrom(res: Response): Promise<LlmError> {
    const body = await res.text().catch(() => '');
    let message = body.slice(0, 400);
    try {
        const parsed = JSON.parse(body) as { error?: { message?: string } };
        if (parsed.error?.message) message = parsed.error.message;
    } catch { /* not JSON: keep the raw body */ }
    if (!message) message = res.statusText || `HTTP ${res.status}`;
    const retry = Number(res.headers.get('retry-after'));
    const retryAfterMs = Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined;
    switch (res.status) {
        case 401: case 403:
            return new LlmError('auth', `Local server rejected the API key: ${message}`);
        case 404:
            return new LlmError('config', `Local server has no such model or path (check the base URL and model name): ${message}`);
        case 400: case 413: case 422:
            return new LlmError('bad_request', message);
        case 429:
            return new LlmError('rate_limit', message, retryAfterMs);
        case 408: case 500: case 502: case 503: case 504:
            return new LlmError('overloaded', message, retryAfterMs);
        default:
            return new LlmError('other', `HTTP ${res.status}: ${message}`, retryAfterMs);
    }
}

class LocalSession implements ChatSession {
    private messages: ChatMessage[];
    private tools: { type: 'function'; function: { name: string; description: string; parameters: unknown } }[];

    constructor(private opts: SessionOptions) {
        this.messages = [];
        this.tools = opts.tools.map(t => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.input_schema } }));
    }

    private buildPrompt(): void {
        const system: ChatMessage = { role: 'system', content: this.opts.system.map(b => b.text).join('\n\n') };
        this.messages = [system, { role: 'user', content: this.opts.kickoff }];
    }

    private requestBody(): Record<string, unknown> {
        return {
            model: this.opts.model,
            messages: this.messages,
            tools: this.tools,
            max_tokens: settings.maxOutputTokens,
            stream: true,
            // Some servers (vLLM, TGI) accept reasoning effort; ones that don't usually ignore it.
            ...(this.opts.effort !== 'high' ? { reasoning_effort: this.opts.effort } : {}),
        };
    }

    /** Keep the request inside the model's context window by shortening the oldest tool outputs. */
    private trimContext(): void {
        const budgetChars = (settings.localContextTokens - settings.maxOutputTokens) * CHARS_PER_TOKEN * 0.85;
        const size = () => JSON.stringify(this.messages).length;
        if (size() <= budgetChars) return;
        const toolIdx = this.messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter(i => i >= 0);
        for (const i of toolIdx.slice(0, Math.max(0, toolIdx.length - KEEP_RECENT_TOOL_RESULTS))) {
            const m = this.messages[i]!;
            if (typeof m.content === 'string' && m.content.length > 400) {
                m.content = `${m.content.slice(0, 300)}\n[older output trimmed to fit the context window]`;
                if (size() <= budgetChars) return;
            }
        }
    }

    async next(signal: AbortSignal): Promise<TurnResult> {
        if (!this.messages.length) this.buildPrompt();
        this.trimContext();

        let res: Response;
        try {
            res = await fetch(`${localBaseUrl()}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeaders() },
                body: JSON.stringify(this.requestBody()),
                signal,
            });
        } catch (error) {
            if (signal.aborted) throw signal.reason;
            throw new LlmError('overloaded', `Could not reach the local server at ${localBaseUrl()}: ${error instanceof Error ? error.message : error}`);
        }
        if (!res.ok || !res.body) throw await errorFrom(res);

        let text = '';
        let reasoning = '';
        const reasoningDetails: unknown[] = [];
        const calls: { id: string; name: string; args: string }[] = [];
        let finish: string | null = null;
        let usage: any = null;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let nl: number;
                while ((nl = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, nl).trim();
                    buffer = buffer.slice(nl + 1);
                    if (!line.startsWith('data:')) continue;
                    const data = line.slice(5).trim();
                    if (data === '[DONE]') continue;
                    let chunk: any;
                    try { chunk = JSON.parse(data); } catch { continue; }

                    if (chunk.usage) usage = chunk.usage;
                    const choice = chunk.choices?.[0];
                    if (!choice) continue;
                    const delta = choice.delta ?? {};
                    if (typeof delta.content === 'string' && delta.content) {
                        text += delta.content;
                        this.opts.onDelta('text', delta.content);
                    }
                    if (typeof delta.reasoning === 'string' && delta.reasoning) {
                        reasoning += delta.reasoning;
                        this.opts.onDelta('thinking', delta.reasoning);
                    }
                    if (Array.isArray(delta.reasoning_details)) reasoningDetails.push(...delta.reasoning_details);
                    for (const tc of delta.tool_calls ?? []) {
                        const i = typeof tc.index === 'number' ? tc.index : calls.length;
                        const call = (calls[i] ??= { id: '', name: '', args: '' });
                        if (tc.id) call.id = tc.id;
                        if (tc.function?.name) call.name += tc.function.name;
                        if (tc.function?.arguments) call.args += tc.function.arguments;
                    }
                    if (choice.finish_reason) finish = choice.finish_reason;
                }
            }
        } catch (error) {
            if (signal.aborted) throw signal.reason;
            if (error instanceof LlmError) throw error;
            throw new LlmError('overloaded', `Local server stream broke off: ${error instanceof Error ? error.message : error}`);
        }

        const toolCalls: ToolCall[] = calls.filter(Boolean).map((c, i) => {
            const id = c.id || `call_${Date.now().toString(36)}_${i}`;
            let input: unknown;
            try { input = c.args.trim() ? JSON.parse(c.args) : {}; } catch { input = { __invalidJson: c.args }; }
            return { id, name: c.name, input };
        });

        const assistant: ChatMessage = { role: 'assistant', content: text || null };
        if (toolCalls.length) {
            assistant.tool_calls = toolCalls.map((t, i) => ({
                id: t.id, type: 'function' as const,
                function: { name: t.name, arguments: calls.filter(Boolean)[i]!.args || '{}' },
            }));
        }
        // Pass reasoning back unchanged so models that rely on it keep their chain across tool calls.
        if (reasoningDetails.length) assistant.reasoning_details = reasoningDetails;
        else if (reasoning) assistant.reasoning = reasoning;
        this.messages.push(assistant);

        const result: TurnResult = {
            stop: 'end_turn', toolCalls, text: text.trim() ? [text] : [], thinking: reasoning.trim() ? [reasoning] : [], notes: [],
            model: this.opts.model,
            costUsd: 0,
            usage: {
                input: Number(usage?.prompt_tokens ?? 0),
                output: Number(usage?.completion_tokens ?? 0),
                cacheRead: Number(usage?.prompt_tokens_details?.cached_tokens ?? 0),
                cacheWrite: Number(usage?.prompt_tokens_details?.cache_write_tokens ?? 0),
            },
        };
        if (finish === 'length') result.stop = 'max_tokens';
        else if (finish === 'content_filter') { result.stop = 'refusal'; result.refusalDetail = 'content filter'; }
        else if (toolCalls.length) result.stop = 'tool_use';
        return result;
    }

    addToolResults(results: ToolResult[], extraText: string[]): void {
        for (const r of results) {
            this.messages.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `ERROR: ${r.text}` : r.text });
        }
        if (extraText.length) this.messages.push({ role: 'user', content: extraText.join('\n\n') });
    }
}

export class LocalProvider implements Provider {
    readonly id = 'local' as const;

    unavailableReason(): string | null {
        return localBaseUrl() ? null : 'Set a local server URL in Settings (e.g. http://localhost:8000/v1) or LOCAL_BASE_URL in .env';
    }

    startSession(options: SessionOptions): ChatSession {
        return new LocalSession(options);
    }
}

export interface LocalModelInfo {
    id: string;
    /** Context window the server reports, if any. */
    contextLength: number | null;
    /** Whether the server reports tool-calling support. null = not reported. */
    tools: boolean | null;
    /** Load status if the server reports one (llama-swap: 'loaded' | 'unloaded'). */
    status: string | null;
}

export interface LocalTestResult {
    ok: boolean;
    detail: string;
    /** Models the server listed, with what it reports about each. */
    models: LocalModelInfo[];
    /** What the server reports about the configured model, if it was in the list. */
    match: LocalModelInfo | null;
}

/**
 * Check that a base URL (and optional key) can serve chat completions: tries /models first (what
 * most servers expose), then falls back to a tiny non-streaming completion. Reports what the server
 * says about the configured model (context length, tool support, load status) so the dashboard can
 * suggest a context window. Used by the dashboard's Test button and /api/local/test.
 */
export async function testLocalServer(baseUrl: string, apiKey: string, model: string): Promise<LocalTestResult> {
    const base = baseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+(:\d+)?(\/\S*)?$/.test(base)) return { ok: false, detail: 'Base URL must be http(s)://host[:port][/path]', models: [], match: null };
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
    try {
        const list = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(10_000) });
        if (list.ok) {
            const body = await list.json().catch(() => null) as {
                data?: {
                    id: string;
                    context_length?: number;
                    context_window?: number;
                    meta?: { n_ctx?: number };
                    capabilities?: { function_calling?: boolean };
                    supported_parameters?: string[];
                    status?: { value?: string };
                }[];
            } | null;
            const models: LocalModelInfo[] = (body?.data ?? []).map(m => {
                const ctx = m.context_length ?? m.context_window ?? m.meta?.n_ctx ?? null;
                const tools = m.capabilities?.function_calling ?? (Array.isArray(m.supported_parameters) ? m.supported_parameters.includes('tools') : null);
                return { id: m.id, contextLength: typeof ctx === 'number' && ctx > 0 ? ctx : null, tools, status: m.status?.value ?? null };
            });
            if (models.length) {
                const wanted = model.trim();
                const match = models.find(m => m.id === wanted) ?? null;
                const parts = [`Connected. ${models.length} model${models.length === 1 ? '' : 's'} served: ${models.slice(0, 6).map(m => m.id).join(', ')}${models.length > 6 ? `, +${models.length - 6} more` : ''}.`];
                if (match) {
                    if (match.contextLength) parts.push(`${match.id}: context ${match.contextLength.toLocaleString('en-US')} tokens.`);
                    if (match.tools === false) parts.push(`Warning: ${match.id} reports no tool-calling support; the agent needs it.`);
                    if (match.status === 'unloaded') parts.push(`${match.id} is unloaded: the first request will be slow while the server loads it.`);
                } else if (wanted) {
                    parts.push(`Note: '${wanted}' is not in that list.`);
                }
                return { ok: true, detail: parts.join(' '), models, match };
            }
            return { ok: true, detail: 'Connected (/models responded, but listed no models).', models: [], match: null };
        }
        // No /models (or it needs auth we don't have): try a real completion.
        const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model: model.trim() || 'default', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
            signal: AbortSignal.timeout(60_000),
        });
        if (res.ok) return { ok: true, detail: 'Connected: the server answered a chat completion. It does not expose /models, so context length and tool support could not be checked.', models: [], match: null };
        const text = (await res.text()).slice(0, 300);
        return { ok: false, detail: `HTTP ${res.status}: ${text || res.statusText}`, models: [], match: null };
    } catch (error) {
        return { ok: false, detail: `Could not reach ${base}: ${error instanceof Error ? error.message : error}`, models: [], match: null };
    }
}

