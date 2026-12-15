import { setTimeout as delay } from 'node:timers/promises';
import { log } from './log.ts';
import {
  createIdleController, IDLE_TIMEOUT_MS, isRecord, MAX_RESPONSE_BYTES, parseServerUrl,
  parseWwwAuthenticate, readBoundedBytes, scrubbedError, streamBounded, tryParseJson,
  type AuthChallenge, type IdleController, type RemoteAuth, type RemoteSpec,
} from './mcp-oauth.ts';

export type { RemoteSpec } from './mcp-oauth.ts';

export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface ToolOutput {
  text: string;
  isError: boolean;
  images: { mimeType: string; data: string }[];
}

/** Thrown by connect/call when a 401 cannot be answered with a stored or refreshed token. */
export class NeedsSignIn extends Error {
  readonly challenge: AuthChallenge;

  constructor(message = 'Sign-in required', challenge: AuthChallenge = {}) {
    super(message);
    this.name = 'NeedsSignIn';
    this.challenge = challenge;
  }
}

type ProtocolMode = { era: 'modern'; version: '2026-07-28' } | { era: 'legacy'; version: string };

class McpError extends Error {
  readonly code?: number;
  readonly data?: unknown;
  readonly status?: number;

  constructor(message: string, info: { code?: number; data?: unknown; status?: number } = {}) {
    super(message);
    Object.assign(this, info);
  }
}

const MODERN_VERSION = '2026-07-28' as const;
const DEFAULT_LEGACY = '2025-11-25';
/** How Halo introduces itself to a plugin. The version is checked against package.json by a test. */
export const CLIENT_INFO = { name: 'Halo Bot', version: '0.2.0' };
const MAX_TOOL_PAGES = 20;
const CODE_UNSUPPORTED_VERSION = -32022;
const MODERN_ERROR_CODES = new Set([-32020, -32021, CODE_UNSUPPORTED_VERSION]);
const rememberedModes = new Map<string, ProtocolMode>();

const abortError = (signal?: AbortSignal) =>
  signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
const isLegacyVersion = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && v >= '2025-03-26' && v <= DEFAULT_LEGACY;

/** Encodes `Mcp-Name` per MCP 2026-07-28: plain visible ASCII passes through; anything else uses `=?base64?...?=`. */
function encodeMcpHeaderValue(value: string): string {
  const plain = value.length > 0 && !/^[\t ]|[\t ]$/.test(value) && /^[\t\x20-\x7e]+$/.test(value);
  return plain && !(value.startsWith('=?base64?') && value.endsWith('?='))
    ? value
    : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function parseRetryAfterMs(header: string | null): number | null {
  const trimmed = header?.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const dateMs = Date.parse(trimmed);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
}

function toRpcError(raw: unknown, status: number): McpError | null {
  if (!isRecord(raw) || !isRecord(raw.error) || typeof raw.error.code !== 'number') return null;
  const msg = typeof raw.error.message === 'string' && raw.error.message ? raw.error.message : `JSON-RPC error ${raw.error.code}`;
  return new McpError(msg, { code: raw.error.code, data: raw.error.data, status });
}

function normalizeTool(raw: unknown): RemoteTool | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name) return null;
  const ann = isRecord(raw.annotations) ? raw.annotations : undefined;
  const annotations: RemoteTool['annotations'] = {
    ...(typeof ann?.readOnlyHint === 'boolean' ? { readOnlyHint: ann.readOnlyHint } : {}),
    ...(typeof ann?.destructiveHint === 'boolean' ? { destructiveHint: ann.destructiveHint } : {}),
  };
  return {
    name: raw.name,
    description: typeof raw.description === 'string' ? raw.description : '',
    inputSchema: isRecord(raw.inputSchema) ? raw.inputSchema : { type: 'object', properties: {} },
    ...(Object.keys(annotations).length ? { annotations } : {}),
  };
}

function formatToolOutput(result: unknown): ToolOutput {
  if (!isRecord(result)) return { text: '', isError: false, images: [] };
  // MCP 2026-07-28 MRTR: Halo cannot interactively answer mid-call input prompts.
  const needsInput = result.resultType === 'input_required' || result.resultType === 'input-required'
    || (isRecord(result.inputRequests) && !Array.isArray(result.content));
  if (needsInput) return { text: 'The server requested additional input that Halo cannot answer.', isError: true, images: [] };

  const textParts: string[] = [];
  const images: { mimeType: string; data: string }[] = [];
  let hasText = false;
  for (const part of Array.isArray(result.content) ? result.content : []) {
    if (!isRecord(part)) continue;
    const type = typeof part.type === 'string' ? part.type : 'unknown';
    if (type === 'text') {
      const chunk = typeof part.text === 'string' ? part.text : '';
      textParts.push(chunk);
      if (chunk) hasText = true;
    } else if (type === 'image') {
      if (typeof part.data === 'string' && typeof part.mimeType === 'string') images.push({ mimeType: part.mimeType, data: part.data });
    } else {
      const detail =
        type === 'resource_link' ? (typeof part.uri === 'string' ? part.uri : typeof part.name === 'string' ? part.name : '') :
        type === 'resource' ? (isRecord(part.resource) && typeof part.resource.uri === 'string' ? part.resource.uri : '') :
        type === 'audio' && typeof part.mimeType === 'string' ? part.mimeType : '';
      textParts.push(detail ? `[${type}: ${detail}]` : `[${type}]`);
    }
  }
  if (!hasText && result.structuredContent !== undefined) textParts.push(JSON.stringify(result.structuredContent));
  return { text: textParts.join('\n'), isError: result.isError === true, images };
}

/** Streamable HTTP client speaking both MCP 2026-07-28 (stateless) and 2025-03-26..2025-11-25 (session-based). */
export class RemoteMcp {
  private spec: RemoteSpec;
  private auth: RemoteAuth | null;
  private loadedTools: RemoteTool[] = [];
  private mode: ProtocolMode | null = null;
  private sessionId: string | undefined;
  private nextId = 1;
  private reinitPromise: Promise<void> | null = null;

  constructor(spec: RemoteSpec, auth: RemoteAuth | null) {
    this.spec = spec;
    this.auth = auth;
  }

  get tools(): RemoteTool[] {
    return this.loadedTools;
  }

  private secretValues(oauthToken?: string): (string | undefined)[] {
    const out: (string | undefined)[] = [oauthToken, this.spec.clientSecret];
    for (const [k, v] of Object.entries(this.spec.headers ?? {})) {
      if (/^(?:authorization|x-api-key|api-key|cookie)$/i.test(k)) {
        out.push(v, v.includes(' ') ? v.slice(v.indexOf(' ') + 1).trim() : undefined);
      }
    }
    return out;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    const serverUrl = parseServerUrl(this.spec.url);
    const key = `${this.spec.id}\0${serverUrl.toString()}`;
    const cached = rememberedModes.get(key);

    if (cached?.era === 'legacy') {
      try {
        await this.connectLegacy(serverUrl, cached.version, signal);
        return;
      } catch (err) {
        // Re-probe modern if a previously legacy server upgraded and now rejects initialize.
        if (err instanceof McpError && err.code !== undefined && MODERN_ERROR_CODES.has(err.code)) rememberedModes.delete(key);
        else throw err;
      }
    }

    // Attempt a modern 2026-07-28 tools/list first (MCP 2026-07-28 Streamable HTTP §Backward Compatibility).
    this.mode = { era: 'modern', version: MODERN_VERSION };
    this.sessionId = undefined;
    try {
      const firstPage = await this.sendJsonRpc(serverUrl, this.mode, 'tools/list', {}, signal);
      rememberedModes.set(key, this.mode);
      await this.collectTools(serverUrl, firstPage, signal);
    } catch (err) {
      rememberedModes.delete(key);
      if (!(err instanceof McpError)) throw err;
      let fallback: string | undefined;
      if (err.code === CODE_UNSUPPORTED_VERSION) {
        const supported = isRecord(err.data) && Array.isArray(err.data.supported) ? err.data.supported : [];
        fallback = supported.filter((v): v is string => typeof v === 'string' && isLegacyVersion(v)).sort().at(-1);
        if (!fallback) throw new Error('Server does not support a compatible MCP protocol version', { cause: err });
      } else if (err.code !== undefined ? !MODERN_ERROR_CODES.has(err.code) : [400, 404, 405, 422].includes(err.status ?? 0)) {
        fallback = DEFAULT_LEGACY;
      }
      if (!fallback) throw err;
      await this.connectLegacy(serverUrl, fallback, signal);
    }
  }

  private async connectLegacy(serverUrl: URL, version: string, signal?: AbortSignal): Promise<void> {
    await this.initializeLegacy(serverUrl, version, signal);
    await this.collectTools(serverUrl, await this.sendJsonRpc(serverUrl, this.mode!, 'tools/list', {}, signal), signal);
  }

  private async initializeLegacy(serverUrl: URL, preferred: string, signal?: AbortSignal): Promise<void> {
    this.sessionId = undefined;
    const initParams = { protocolVersion: preferred, capabilities: {}, clientInfo: CLIENT_INFO };
    const result = await this.sendJsonRpc(serverUrl, { era: 'legacy', version: preferred }, 'initialize', initParams, signal, { init: true });
    const version = isRecord(result) && typeof result.protocolVersion === 'string' ? result.protocolVersion : preferred;
    if (!isLegacyVersion(version)) throw new Error(`Server negotiated unsupported MCP protocol version ${version}`);
    this.mode = { era: 'legacy', version };
    rememberedModes.set(`${this.spec.id}\0${serverUrl.toString()}`, this.mode);
    await this.sendJsonRpc(serverUrl, this.mode, 'notifications/initialized', {}, signal, { notify: true });
  }

  private async collectTools(serverUrl: URL, firstPage: unknown, signal?: AbortSignal): Promise<void> {
    const all: RemoteTool[] = [];
    const seen = new Set<string>();
    let page = firstPage;
    for (let i = 1; i <= MAX_TOOL_PAGES; i++) {
      if (isRecord(page) && Array.isArray(page.tools)) {
        for (const t of page.tools.map(normalizeTool)) if (t) all.push(t);
      }
      const next = isRecord(page) && typeof page.nextCursor === 'string' ? page.nextCursor : '';
      if (!next || i === MAX_TOOL_PAGES || seen.has(next)) break;
      seen.add(next);
      page = await this.sendJsonRpc(serverUrl, this.mode!, 'tools/list', { cursor: next }, signal);
    }
    this.loadedTools = all;
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutput> {
    const serverUrl = parseServerUrl(this.spec.url);
    if (!this.mode) {
      const cached = rememberedModes.get(`${this.spec.id}\0${serverUrl.toString()}`);
      if (cached?.era === 'legacy') await this.initializeLegacy(serverUrl, cached.version, signal);
      else this.mode = { era: 'modern', version: MODERN_VERSION };
    }
    return formatToolOutput(await this.sendJsonRpc(serverUrl, this.mode!, 'tools/call', { name, arguments: args }, signal));
  }

  async close(): Promise<void> {
    const sid = this.sessionId;
    const mode = this.mode;
    this.sessionId = undefined;
    if (!sid || mode?.era !== 'legacy') return;
    try {
      await this.sendSilent(parseServerUrl(this.spec.url), mode, 'DELETE', undefined, undefined, AbortSignal.timeout(5_000), sid);
    } catch {
      /* close must never throw */
    }
  }

  private async buildHeaders(
    mode: ProtocolMode,
    opts: { method?: string; mcpName?: string; sessionId?: string; token?: string; init?: boolean },
  ): Promise<{ headers: Headers; oauthToken: string | undefined; hasCredentials: boolean }> {
    const headers = new Headers(this.spec.headers);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    if (mode.era === 'modern') {
      headers.set('mcp-protocol-version', mode.version);
      if (opts.method) headers.set('mcp-method', opts.method);
      if (opts.mcpName !== undefined) headers.set('mcp-name', encodeMcpHeaderValue(opts.mcpName));
    } else if (!opts.init) {
      headers.set('mcp-protocol-version', mode.version);
      if (opts.sessionId) headers.set('mcp-session-id', opts.sessionId);
    }
    let oauthToken: string | undefined;
    if (!headers.has('authorization') && this.auth) {
      // RemoteAuth verifies spec.url's origin before returning a stored token.
      const candidate = opts.token ?? (await this.auth.token(this.spec));
      if (candidate) {
        headers.set('authorization', `Bearer ${candidate}`);
        oauthToken = candidate;
      }
    }
    return { headers, oauthToken, hasCredentials: headers.has('authorization') };
  }

  private async sendJsonRpc(
    serverUrl: URL,
    mode: ProtocolMode,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    state: { init?: boolean; notify?: boolean; retriedAuth?: boolean; retriedSession?: boolean; retriedRate?: boolean; token?: string } = {},
  ): Promise<unknown> {
    if (signal?.aborted) throw abortError(signal);
    const requestId = state.notify ? undefined : this.nextId++;
    const sentSessionId = mode.era === 'legacy' && !state.init ? this.sessionId : undefined;
    const { headers, oauthToken, hasCredentials } = await this.buildHeaders(mode, {
      method,
      mcpName: method === 'tools/call' && typeof params.name === 'string' ? params.name : undefined,
      sessionId: sentSessionId,
      token: state.token,
      init: state.init,
    });
    const secrets = this.secretValues(oauthToken);
    const meta = {
      'io.modelcontextprotocol/protocolVersion': mode.version,
      'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const bodyParams = mode.era === 'modern' ? { ...params, _meta: meta } : params;
    const body = JSON.stringify({ jsonrpc: '2.0', ...(requestId !== undefined ? { id: requestId } : {}), method, params: bodyParams });

    const idle = createIdleController(IDLE_TIMEOUT_MS, signal);
    try {
      const response = await fetch(serverUrl.toString(), { method: 'POST', headers, body, redirect: 'manual', signal: idle.signal });
      const drop = () => {
        idle.dispose();
        return response.body?.cancel().catch(() => {});
      };

      if (response.status >= 300 && response.status < 400) {
        await drop();
        const msg = hasCredentials ? 'Refused redirect on authenticated MCP request' : 'Unexpected redirect from MCP server';
        throw new Error(`${msg} (HTTP ${response.status})`);
      }

      if (response.status === 401) {
        const challenge = parseWwwAuthenticate(response.headers.get('www-authenticate'));
        await drop();
        if (!state.retriedAuth && this.auth && oauthToken !== undefined) {
          const fresh = await this.auth.refresh(this.spec, oauthToken);
          if (fresh) {
            return this.sendJsonRpc(serverUrl, mode, method, params, signal, { ...state, retriedAuth: true, token: fresh });
          }
        }
        throw new NeedsSignIn('Authentication required', challenge);
      }

      // Legacy 2025 session expiry: HTTP 404 when a session id was sent triggers one fresh initialize.
      if (response.status === 404 && mode.era === 'legacy' && sentSessionId && !state.notify && !state.retriedSession) {
        await drop();
        if (!this.sessionId || this.sessionId === sentSessionId) {
          const v = this.mode?.era === 'legacy' ? this.mode.version : DEFAULT_LEGACY;
          await (this.reinitPromise ??= this.initializeLegacy(serverUrl, v, signal).finally(() => { this.reinitPromise = null; }));
        }
        return this.sendJsonRpc(serverUrl, this.mode ?? mode, method, params, signal, { ...state, retriedSession: true });
      }

      // Retry 429 and 503 with Retry-After <= 10s once for tools/list, never for tools/call.
      if ((response.status === 429 || response.status === 503) && method === 'tools/list' && !state.retriedRate) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        if (retryAfterMs !== null && retryAfterMs <= 10_000) {
          await drop();
          if (retryAfterMs > 0) await delay(retryAfterMs, undefined, { signal, ref: false });
          return this.sendJsonRpc(serverUrl, mode, method, params, signal, { ...state, retriedRate: true });
        }
      }

      if (state.notify) {
        await drop();
        if (!response.ok) throw new McpError(`MCP notification ${method} failed (HTTP ${response.status})`, { status: response.status });
        return undefined;
      }

      if (state.init && response.ok) {
        const sid = response.headers.get('mcp-session-id');
        if (sid && /^[\x21-\x7e]+$/.test(sid)) this.sessionId = sid;
      }

      if (response.ok && (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
        return await this.readSseReply(response, requestId!, serverUrl, mode, idle, oauthToken, signal);
      }

      const parsed = tryParseJson(await readBoundedBytes(response, MAX_RESPONSE_BYTES, idle));
      const rpcErr = toRpcError(parsed, response.status);
      if (rpcErr) throw rpcErr;
      if (!response.ok) throw new McpError(`MCP server returned HTTP ${response.status}`, { status: response.status });
      if (!isRecord(parsed) || !('result' in parsed) || parsed.id !== requestId) {
        throw new Error('MCP server returned an invalid JSON-RPC response');
      }
      return parsed.result;
    } catch (err) {
      if (err instanceof NeedsSignIn || err instanceof McpError) throw err;
      if (idle.callerAborted()) {
        if (mode.era === 'legacy' && !state.init && requestId !== undefined) {
          const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'Request aborted' } };
          await this.sendSilent(serverUrl, mode, 'POST', cancel, oauthToken, AbortSignal.timeout(1_500));
        }
        throw abortError(signal);
      }
      if (err instanceof Error && err.name === 'AbortError') throw err;
      if (idle.timedOut()) throw new Error('MCP request timed out after 120s without data', { cause: err });
      throw scrubbedError(err, secrets);
    } finally {
      idle.dispose();
    }
  }

  private async readSseReply(
    response: Response, expectedId: number, serverUrl: URL, mode: ProtocolMode,
    idle: IdleController, oauthToken: string | undefined, signal?: AbortSignal,
  ): Promise<unknown> {
    const decoder = new TextDecoder('utf-8');
    const pendingReplies = new Set<Promise<void>>();
    let pending = '';
    let dataLines: string[] = [];
    let matched: { value: unknown } | undefined;

    const feedChunk = (text: string, flush: boolean) => {
      pending += text;
      // Hold a trailing CR across chunk boundaries so CRLF is not split into two line breaks.
      const hold = !flush && pending.endsWith('\r') ? '\r' : '';
      const lines = (flush ? `${pending}\n\n` : hold ? pending.slice(0, -1) : pending).split(/\r\n|\n|\r/);
      pending = flush ? '' : lines.pop()! + hold;

      for (const line of lines) {
        if (line.startsWith('data:')) {
          dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
          continue;
        }
        if (line !== '' || dataLines.length === 0) continue;
        const payload = dataLines.join('\n').trim();
        dataLines = [];
        if (!payload) continue;
        let msg: unknown;
        try { msg = JSON.parse(payload); } catch { continue; }
        if (!isRecord(msg)) continue;

        // Server-to-client requests carry `method` in the server's id space; never match against our own ids.
        if (typeof msg.method === 'string') {
          if (mode.era === 'legacy' && msg.id !== undefined && msg.id !== null) {
            const replyBody = msg.method === 'ping'
              ? { jsonrpc: '2.0', id: msg.id, result: {} }
              : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
            const task = this.sendSilent(serverUrl, mode, 'POST', replyBody, oauthToken, signal)
              .finally(() => pendingReplies.delete(task));
            pendingReplies.add(task);
          }
          continue;
        }
        if (msg.id === expectedId && ('result' in msg || 'error' in msg)) {
          const rpcErr = toRpcError(msg, response.status);
          if (rpcErr) throw rpcErr;
          matched = { value: msg.result };
          return true;
        }
      }
      return false;
    };

    try {
      await streamBounded(response, MAX_RESPONSE_BYTES, idle, (chunk) => feedChunk(decoder.decode(chunk, { stream: true }), false));
      if (!matched) feedChunk(decoder.decode(), true);
      if (!matched) throw new Error('SSE stream ended before a response was received');
      return matched.value;
    } finally {
      await Promise.allSettled(pendingReplies);
    }
  }

  private async sendSilent(
    serverUrl: URL, mode: ProtocolMode, httpMethod: 'POST' | 'DELETE', payload: Record<string, unknown> | undefined,
    oauthToken: string | undefined, signal?: AbortSignal, sessionOverride?: string,
  ): Promise<void> {
    try {
      const { headers } = await this.buildHeaders(mode, { sessionId: sessionOverride ?? this.sessionId, token: oauthToken });
      const res = await fetch(serverUrl.toString(), {
        method: httpMethod, headers, ...(payload ? { body: JSON.stringify(payload) } : {}), redirect: 'manual', signal,
      });
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      if (httpMethod === 'POST') {
        log('warn', 'mcp.http.post_failed', { server: this.spec.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}
