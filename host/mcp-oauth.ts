import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { BlockList, isIP, type AddressInfo } from 'node:net';
import { scrub } from './audit.ts';
import { log } from './log.ts';

export interface RemoteSpec {
  id: string;
  url: string;
  /** static headers the user configured, e.g. Authorization */
  headers?: Record<string, string>;
  clientId?: string;
  clientSecret?: string;
}

export interface TokenVault {
  load(serverId: string): string | undefined;
  save(serverId: string, sealed: string): void;
  remove(serverId: string): void;
}

export interface AuthChallenge {
  resourceMetadataUrl?: string;
  scope?: string;
}

export interface IdleController {
  signal: AbortSignal;
  touch: () => void;
  dispose: () => void;
  timedOut: () => boolean;
  callerAborted: () => boolean;
}

interface StoredAuth {
  origin: string;
  resource: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  clientSecret?: string;
  useBasicClientAuth?: boolean;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
}

type NetZone = 'loopback' | 'private' | 'public';

export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const IDLE_TIMEOUT_MS = 120_000;

// Halo has no hosted metadata document URL; kept here so the MCP 2026-07-28 registration priority stays in one place.
const CLIENT_METADATA_DOCUMENT_URL: string | null = null;

// Node's BlockList matches IPv4, IPv6 and IPv4-mapped IPv6 addresses (e.g. ::ffff:192.168.1.1).
const LOOPBACK_NETS = new BlockList();
LOOPBACK_NETS.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_NETS.addAddress('::1', 'ipv6');

const PRIVATE_NETS = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE_NETS.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10],
  ['ff00::', 8], ['2001:db8::', 32], ['100::', 64], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
] as const) PRIVATE_NETS.addSubnet(net, prefix, 'ipv6');

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function tryParseJson(bytes: Uint8Array): unknown {
  if (!bytes.byteLength) return null;
  try { return JSON.parse(new TextDecoder('utf-8').decode(bytes)) as unknown; } catch { return null; }
}

const stripHost = (h: string) => h.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();

function classifyIp(ip: string): NetZone {
  const clean = ip.split('%')[0]!;
  const family = isIP(clean);
  if (family !== 4 && family !== 6) return 'private';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  return LOOPBACK_NETS.check(clean, type) ? 'loopback' : PRIVATE_NETS.check(clean, type) ? 'private' : 'public';
}

function classifyHostStatic(hostname: string): NetZone | 'domain' {
  const host = stripHost(hostname);
  if (!host) return 'private';
  if (isIP(host)) return classifyIp(host);
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  return !host.includes('.') || /\.(?:local|internal|home\.arpa|lan)$/.test(host) ? 'private' : 'domain';
}

export const isLoopbackHost = (hostname: string): boolean => classifyHostStatic(hostname) === 'loopback';

/** Validates an MCP or OAuth URL: https only, except http on loopback hosts. */
export function parseServerUrl(raw: string): URL {
  const url = URL.parse(raw);
  if (!url) throw new Error('Invalid MCP server URL');
  if (url.username || url.password) throw new Error('Refusing URL with embedded credentials');
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) return url;
  throw new Error(`Refusing non-HTTPS URL for host ${url.hostname || '(empty)'}`);
}

/**
 * Resolves a host's network zone. Untrusted targets (`strictPrivate = false`) fail closed if any IP is
 * local; the MCP server (`strictPrivate = true`) requires every IP to be private so a public host
 * cannot unlock LAN probing by advertising an extra private A record.
 */
async function resolveZone(hostname: string, strictPrivate: boolean): Promise<NetZone> {
  const staticZone = classifyHostStatic(hostname);
  if (staticZone !== 'domain') return staticZone;
  try {
    const zones = (await lookup(stripHost(hostname), { all: true, verbatim: true })).map((r) => classifyIp(r.address));
    if (zones.length === 0) return 'public';
    if (strictPrivate) return zones.every((z) => z === 'private') ? 'private' : 'public';
    return zones.includes('loopback') ? 'loopback' : zones.includes('private') ? 'private' : 'public';
  } catch {
    return 'public';
  }
}

/** Blocks server-supplied URLs targeting loopback or LAN unless the MCP server itself lives in that zone. */
export async function assertSafeDiscoveryUrl(raw: string, serverUrl: URL): Promise<URL> {
  const target = parseServerUrl(raw);
  const serverStatic = classifyHostStatic(serverUrl.hostname);
  const targetZone = await resolveZone(target.hostname, false);
  if (targetZone === 'loopback' && serverStatic !== 'loopback') {
    throw new Error('Refusing loopback URL advertised by a non-loopback server');
  }
  if (targetZone === 'private') {
    const serverZone = serverStatic === 'domain' ? await resolveZone(serverUrl.hostname, true) : serverStatic;
    if (serverZone !== 'private') throw new Error('Refusing private network URL advertised by a server outside that network');
  }
  return target;
}

/** Canonical RFC 8707 resource identifier: lowercase scheme/host, no fragment, no bare trailing slash. */
export const canonicalResourceUri = (serverUrl: URL): string =>
  `${serverUrl.origin}${serverUrl.pathname === '/' ? '' : serverUrl.pathname}${serverUrl.search}`;

/** Strips known secrets and token-like patterns so credentials never appear in errors. */
export function scrubError(message: string, secrets: readonly (string | undefined)[] = []): string {
  let out = message;
  for (const secret of secrets) if (secret) out = out.split(secret).join('[withheld]');
  return scrub(out);
}

/** Wraps a caught error with secrets stripped and without attaching a raw cause. */
export const scrubbedError = (err: unknown, secrets: readonly (string | undefined)[] = []): Error =>
  new Error(scrubError(err instanceof Error ? err.message : String(err), secrets));

/** Parses `resource_metadata` and `scope` from a `WWW-Authenticate` Bearer challenge (RFC 9110 / 9728). */
export function parseWwwAuthenticate(header: string | null): AuthChallenge {
  if (!header) return {};
  const challenge: AuthChallenge = {};
  let inBearer = false;
  for (const m of header.matchAll(/([!#$%&'*+\-.^_`|~0-9a-z]+)(?:\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s,]+)))?/gi)) {
    const name = m[1]!.toLowerCase();
    if (m[2] === undefined && m[3] === undefined) {
      inBearer = name === 'bearer';
      continue;
    }
    if (!inBearer) continue;
    const value = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]!;
    if (name === 'resource_metadata' && value) challenge.resourceMetadataUrl = value;
    if (name === 'scope' && value) challenge.scope = value;
  }
  return challenge;
}

/** Combines a resettable inactivity timer and an optional caller AbortSignal into one signal. */
export function createIdleController(idleTimeoutMs: number, caller?: AbortSignal): IdleController {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(
      () => ac.abort(new Error(`Request timed out after ${Math.round(idleTimeoutMs / 1000)}s without data`)),
      idleTimeoutMs,
    );
    timer.unref?.();
  };
  if (!caller?.aborted) arm();
  return {
    signal: caller ? AbortSignal.any([ac.signal, caller]) : ac.signal,
    touch: () => { if (!ac.signal.aborted && !caller?.aborted) arm(); },
    dispose: () => { if (timer) clearTimeout(timer); timer = null; },
    timedOut: () => ac.signal.aborted,
    callerAborted: () => Boolean(caller?.aborted),
  };
}

/** Streams a response body with a byte cap and idle-timeout reset per chunk; stops early if onChunk returns true. */
export async function streamBounded(
  response: Response,
  maxBytes: number,
  idle: IdleController,
  onChunk: (chunk: Uint8Array) => boolean | void,
): Promise<void> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Response body exceeds ${maxBytes} byte limit`);
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      idle.touch();
      if ((total += value.byteLength) > maxBytes) throw new Error(`Response body exceeds ${maxBytes} byte limit`);
      if (onChunk(value) === true) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Reads a full response body with a strict byte cap and idle-timeout reset per chunk. */
export async function readBoundedBytes(response: Response, maxBytes: number, idle: IdleController): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await streamBounded(response, maxBytes, idle, (chunk) => { chunks.push(chunk); });
  return Buffer.concat(chunks);
}

function htmlPage(heading: string, detail: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const title = esc(heading);
  const body = esc(`${detail} You can close this window.`);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`;
}

async function startLoopbackListener(
  expectedState: string, expectedIssuer: string, issRequired: boolean, signal?: AbortSignal,
): Promise<{ redirectUri: string; wait: Promise<{ code?: string; error?: string }>; close: () => void }> {
  let resolveWait!: (value: { code?: string; error?: string }) => void;
  let rejectWait!: (error: Error) => void;
  const wait = new Promise<{ code?: string; error?: string }>((res, rej) => { resolveWait = res; rejectWait = rej; });
  let settled = false;
  let closed = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;

  const reply = (res: ServerResponse, status: number, body: string, settle?: () => void) => {
    res.writeHead(status, {
      'content-type': body.startsWith('<!') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      connection: 'close',
    });
    // Close and settle only after flushing so the browser never hits a reset socket.
    res.end(body, () => { if (settle) { close(); settle(); } });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parsed = URL.parse(req.url ?? '/', 'http://127.0.0.1');
    if (!parsed || req.method !== 'GET' || parsed.pathname !== '/callback' || settled) {
      return void reply(res, 404, 'Not found');
    }
    settled = true;
    const fail = (detail: string, msg: string) =>
      reply(res, 400, htmlPage('Sign-in failed', detail), () => rejectWait(new Error(msg)));

    const state = parsed.searchParams.get('state');
    const a = Buffer.from(state ?? '', 'utf8');
    const b = Buffer.from(expectedState, 'utf8');
    if (state === null || a.length !== b.length || !timingSafeEqual(a, b)) {
      return void reply(res, 404, 'Not found', () => rejectWait(new Error('OAuth callback state mismatch')));
    }

    const iss = parsed.searchParams.get('iss');
    // RFC 9207 §2.4: validate iss before acting on or displaying any error parameters.
    if (issRequired && iss === null) return void fail('Missing issuer confirmation.', 'OAuth callback missing required iss parameter');
    if (iss !== null && iss !== expectedIssuer) return void fail('Issuer did not match.', 'OAuth callback issuer mismatch');

    const oauthError = parsed.searchParams.get('error');
    if (oauthError) {
      const safeErr = oauthError.replace(/[\r\n]+/g, ' ').slice(0, 100);
      const safeDesc = parsed.searchParams.get('error_description')?.replace(/[\r\n]+/g, ' ').slice(0, 200);
      const msg = `${safeDesc ? `${safeErr}: ${safeDesc}` : safeErr}.`;
      return void reply(res, 400, htmlPage('Sign-in cancelled', msg), () => resolveWait({ error: safeErr }));
    }

    const code = parsed.searchParams.get('code');
    if (!code) return void fail('No authorization code was returned.', 'OAuth callback missing authorization code');
    reply(res, 200, htmlPage('Signed in', 'Sign-in complete.'), () => resolveWait({ code }));
  });

  const cancel = (err: Error) => {
    if (!settled) { settled = true; rejectWait(err); }
    close();
  };
  const onAbort = () => cancel(new DOMException('Sign-in aborted', 'AbortError'));
  const close = () => {
    if (closed) return;
    closed = true;
    if (timeout) clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
    server.close();
    server.closeAllConnections?.();
  };

  await new Promise<void>((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', res));
  timeout = setTimeout(() => cancel(new Error('OAuth sign-in timed out after 5 minutes')), 5 * 60_000);
  timeout.unref?.();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return { redirectUri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`, wait, close };
}

const oauthErrorCode = (parsed: unknown): string =>
  isRecord(parsed) && typeof parsed.error === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(parsed.error) ? parsed.error : 'unknown_error';

/** Fetches JSON over GET or POST without following redirects, enforcing the byte cap and idle timeout. */
async function fetchJson(
  url: URL,
  opts: { body?: URLSearchParams | Record<string, unknown>; clientId?: string; clientSecret?: string; useBasic?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ ok: boolean; status: number; json: unknown }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (opts.body instanceof URLSearchParams) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    if (opts.clientId) {
      if (opts.clientSecret && opts.useBasic) {
        const pair = `${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.clientSecret)}`;
        headers.authorization = `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
      } else {
        opts.body.set('client_id', opts.clientId);
        if (opts.clientSecret) opts.body.set('client_secret', opts.clientSecret);
      }
    }
    body = opts.body.toString();
  } else if (opts.body) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const idle = createIdleController(opts.timeoutMs ?? IDLE_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetch(url.toString(), { method: body ? 'POST' : 'GET', headers, body, redirect: 'manual', signal: idle.signal });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`OAuth endpoint redirected (${res.status})`);
    }
    return { ok: res.ok, status: res.status, json: tryParseJson(await readBoundedBytes(res, MAX_RESPONSE_BYTES, idle)) };
  } finally {
    idle.dispose();
  }
}

async function fetchFirstMetadata(candidates: string[], serverUrl: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let lastStatus = 0;
  for (const candidate of candidates) {
    const { ok, status, json } = await fetchJson(await assertSafeDiscoveryUrl(candidate, serverUrl), { signal });
    lastStatus = status;
    if (ok && isRecord(json)) return json;
  }
  throw new Error(`Could not load OAuth metadata (HTTP ${lastStatus || 'error'})`);
}

function parseTokenReply(parsed: unknown): { accessToken: string; refreshToken?: string; expiresAt?: number; scope?: string } | null {
  if (!isRecord(parsed) || typeof parsed.access_token !== 'string' || !parsed.access_token) return null;
  const expiresIn = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) ? parsed.expires_in : undefined;
  return {
    accessToken: parsed.access_token,
    refreshToken: typeof parsed.refresh_token === 'string' && parsed.refresh_token ? parsed.refresh_token : undefined,
    expiresAt: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
    scope: typeof parsed.scope === 'string' ? parsed.scope : undefined,
  };
}

/** Manages OAuth 2.1 discovery, PKCE S256 sign-in, token refresh and revocation for remote MCP servers. */
export class RemoteAuth {
  private vault: TokenVault;
  private openBrowser: (url: string) => void;
  private clientName: string;
  private inflightRefresh = new Map<string, Promise<string | undefined>>();

  constructor(opts: { vault: TokenVault; openBrowser: (url: string) => void; clientName: string }) {
    this.vault = opts.vault;
    this.openBrowser = opts.openBrowser;
    this.clientName = opts.clientName;
  }

  private loadRecord(serverId: string): StoredAuth | undefined {
    const raw = this.vault.load(serverId);
    if (!raw) return undefined;
    try {
      const p = JSON.parse(raw) as unknown;
      const req = ['origin', 'resource', 'issuer', 'tokenEndpoint', 'clientId', 'accessToken'];
      return isRecord(p) && req.every((k) => typeof p[k] === 'string') ? (p as unknown as StoredAuth) : undefined;
    } catch {
      return undefined;
    }
  }

  private creds(spec: RemoteSpec, stored: StoredAuth) {
    const configured = spec.clientId?.trim();
    return {
      clientId: configured || stored.clientId,
      clientSecret: configured ? spec.clientSecret : stored.clientSecret,
      useBasic: stored.useBasicClientAuth === true,
    };
  }

  async token(spec: RemoteSpec): Promise<string | undefined> {
    const serverUrl = parseServerUrl(spec.url);
    await this.inflightRefresh.get(`${spec.id}\0${serverUrl.origin}`);
    const stored = this.loadRecord(spec.id);
    if (!stored || stored.origin !== serverUrl.origin) return undefined;
    if (stored.expiresAt === undefined || stored.expiresAt - Date.now() > 60_000) return stored.accessToken;
    const refreshed = stored.refreshToken ? await this.refresh(spec, stored.accessToken) : undefined;
    return refreshed ?? (stored.expiresAt > Date.now() ? stored.accessToken : undefined);
  }

  async refresh(spec: RemoteSpec, rejected: string): Promise<string | undefined> {
    const serverUrl = parseServerUrl(spec.url);
    const key = `${spec.id}\0${serverUrl.origin}`;
    const existing = this.inflightRefresh.get(key);
    if (existing) return existing;

    const stored = this.loadRecord(spec.id);
    if (!stored || stored.origin !== serverUrl.origin) return undefined;
    // Reuse a token another caller already rotated so we never burn a single-use refresh token.
    if (stored.accessToken && stored.accessToken !== rejected) return stored.accessToken;
    if (!stored.refreshToken) return undefined;

    const task = this.runRefresh(spec, serverUrl, stored).finally(() => {
      if (this.inflightRefresh.get(key) === task) this.inflightRefresh.delete(key);
    });
    this.inflightRefresh.set(key, task);
    return task;
  }

  private async runRefresh(spec: RemoteSpec, serverUrl: URL, stored: StoredAuth): Promise<string | undefined> {
    const secrets = [stored.accessToken, stored.refreshToken, stored.clientSecret, spec.clientSecret];
    try {
      const tokenUrl = await assertSafeDiscoveryUrl(stored.tokenEndpoint, serverUrl);
      const auth = this.creds(spec, stored);
      const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: stored.refreshToken!, resource: stored.resource });
      const res = await fetchJson(tokenUrl, { body: form, ...auth });
      if (!res.ok) {
        const code = oauthErrorCode(res.json);
        log('warn', 'mcp.oauth.refresh_failed', { server: spec.id, status: res.status, code });
        if (res.status === 400 && code === 'invalid_grant') this.vault.remove(spec.id);
        return undefined;
      }
      const tokens = parseTokenReply(res.json);
      if (!tokens) return undefined;
      // Store rotated refresh tokens before returning the access token so a crash cannot lose them.
      this.vault.save(spec.id, JSON.stringify({
        ...stored, clientId: auth.clientId, clientSecret: auth.clientSecret, accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? stored.refreshToken, expiresAt: tokens.expiresAt, scope: tokens.scope ?? stored.scope,
      } satisfies StoredAuth));
      return tokens.accessToken;
    } catch (err) {
      log('warn', 'mcp.oauth.refresh_error', { server: spec.id, error: scrubError(err instanceof Error ? err.message : String(err), secrets) });
      return undefined;
    }
  }

  async signIn(spec: RemoteSpec, challenge: AuthChallenge, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new DOMException('Sign-in aborted', 'AbortError');
    const serverUrl = parseServerUrl(spec.url);
    const resource = canonicalResourceUri(serverUrl);
    const secrets: (string | undefined)[] = [spec.clientSecret];

    try {
      const { origin, pathname } = serverUrl;
      const prmPaths = challenge.resourceMetadataUrl
        ? [challenge.resourceMetadataUrl]
        : [...(pathname.length > 1 ? [`${origin}/.well-known/oauth-protected-resource${pathname}`] : []), `${origin}/.well-known/oauth-protected-resource`];
      const prm = await fetchFirstMetadata(prmPaths, serverUrl, signal).catch((error: unknown) => {
        if (challenge.resourceMetadataUrl || signal?.aborted) throw error;
        // Servers from before that document existed sign people in themselves (MCP 2025-03-26).
        return { authorization_servers: [origin] } as Record<string, unknown>;
      });
      const issuer = Array.isArray(prm.authorization_servers) && typeof prm.authorization_servers[0] === 'string'
        ? prm.authorization_servers[0]
        : '';
      if (!issuer) throw new Error('Protected resource metadata did not list an authorization server');

      const issuerUrl = await assertSafeDiscoveryUrl(issuer, serverUrl);
      if (issuerUrl.search || issuerUrl.hash) throw new Error('Authorization server issuer must not contain query or fragment');
      const io = issuerUrl.origin;
      const p = issuerUrl.pathname.replace(/\/+$/, '');
      // RFC 8414 §3.1 and OpenID Connect Discovery 1.0 well-known candidate order.
      const asPaths = p
        ? [`${io}/.well-known/oauth-authorization-server${p}`, `${io}/.well-known/openid-configuration${p}`, `${io}${p}/.well-known/openid-configuration`]
        : [`${io}/.well-known/oauth-authorization-server`, `${io}/.well-known/openid-configuration`];
      const meta = await fetchFirstMetadata(asPaths, serverUrl, signal);
      if (meta.issuer !== issuer) throw new Error('Authorization server metadata issuer does not match expected issuer');
      if (typeof meta.authorization_endpoint !== 'string' || typeof meta.token_endpoint !== 'string') {
        throw new Error('Authorization server metadata is missing required endpoints');
      }
      if (!Array.isArray(meta.code_challenge_methods_supported) || !meta.code_challenge_methods_supported.includes('S256')) {
        throw new Error('Authorization server does not advertise PKCE S256 support');
      }

      const authEndpoint = await assertSafeDiscoveryUrl(meta.authorization_endpoint, serverUrl);
      const tokenEndpoint = await assertSafeDiscoveryUrl(meta.token_endpoint, serverUrl);
      const state = randomBytes(32).toString('base64url');
      const codeVerifier = randomBytes(32).toString('base64url');
      secrets.push(codeVerifier);
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

      const listener = await startLoopbackListener(state, issuer, meta.authorization_response_iss_parameter_supported === true, signal);
      try {
        const client = await this.resolveClient(spec, meta, listener.redirectUri, serverUrl, signal);
        secrets.push(client.clientSecret);
        const supportedScopes = Array.isArray(prm.scopes_supported)
          ? prm.scopes_supported.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).map((s) => s.trim()).join(' ')
          : '';
        const scope = challenge.scope?.trim() || supportedScopes || undefined;

        const authorizeUrl = new URL(authEndpoint.toString());
        for (const [k, v] of Object.entries({
          response_type: 'code', client_id: client.clientId, redirect_uri: listener.redirectUri,
          code_challenge: codeChallenge, code_challenge_method: 'S256', state, resource, ...(scope ? { scope } : {}),
        })) authorizeUrl.searchParams.set(k, v);
        this.openBrowser(authorizeUrl.toString());

        const callback = await listener.wait;
        if (callback.error) throw new Error(`Authorization server refused sign-in (${callback.error})`);
        secrets.push(callback.code);

        const methods = meta.token_endpoint_auth_methods_supported;
        const useBasic = Array.isArray(methods) && methods.includes('client_secret_basic') && !methods.includes('client_secret_post');
        const form = new URLSearchParams({
          grant_type: 'authorization_code', code: callback.code!, redirect_uri: listener.redirectUri, code_verifier: codeVerifier, resource,
        });
        const res = await fetchJson(tokenEndpoint, { body: form, ...client, useBasic, signal });
        if (!res.ok) throw new Error(`Token exchange failed (HTTP ${res.status}, ${oauthErrorCode(res.json)})`);
        const exchanged = parseTokenReply(res.json);
        if (!exchanged) throw new Error('Token endpoint did not return an access token');
        secrets.push(exchanged.accessToken, exchanged.refreshToken);

        this.vault.save(spec.id, JSON.stringify({
          origin, resource, issuer, tokenEndpoint: tokenEndpoint.toString(),
          revocationEndpoint: typeof meta.revocation_endpoint === 'string' ? meta.revocation_endpoint : undefined,
          clientId: client.clientId, clientSecret: client.clientSecret, useBasicClientAuth: useBasic,
          accessToken: exchanged.accessToken, refreshToken: exchanged.refreshToken,
          expiresAt: exchanged.expiresAt, scope: exchanged.scope ?? scope,
        } satisfies StoredAuth));
      } finally {
        listener.close();
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw scrubbedError(err, secrets);
    }
  }

  async signOut(spec: RemoteSpec): Promise<void> {
    const stored = this.loadRecord(spec.id);
    if (!stored) return;
    try {
      if (stored.revocationEndpoint) {
        const revokeUrl = await assertSafeDiscoveryUrl(stored.revocationEndpoint, parseServerUrl(spec.url));
        const auth = { ...this.creds(spec, stored), timeoutMs: 5_000 };
        const targets: [string, string][] = [
          ...(stored.refreshToken ? [['refresh_token', stored.refreshToken] as [string, string]] : []),
          ['access_token', stored.accessToken],
        ];
        for (const [hint, token] of targets) {
          await fetchJson(revokeUrl, { body: new URLSearchParams({ token, token_type_hint: hint }), ...auth });
        }
      }
    } catch {
      /* revocation is best-effort; forgetting the local token still proceeds */
    } finally {
      this.vault.remove(spec.id);
    }
  }

  /** Client registration order (MCP 2026-07-28): configured clientId, CIMD (skipped: none hosted), DCR, else error. */
  private async resolveClient(
    spec: RemoteSpec,
    meta: Record<string, unknown>,
    redirectUri: string,
    serverUrl: URL,
    signal?: AbortSignal,
  ): Promise<{ clientId: string; clientSecret?: string }> {
    if (spec.clientId?.trim()) return { clientId: spec.clientId.trim(), clientSecret: spec.clientSecret };
    if (meta.client_id_metadata_document_supported === true && CLIENT_METADATA_DOCUMENT_URL) {
      return { clientId: CLIENT_METADATA_DOCUMENT_URL };
    }
    if (typeof meta.registration_endpoint !== 'string' || !meta.registration_endpoint) {
      throw new Error('Authorization server does not support dynamic client registration; configure a clientId for this server.');
    }
    const res = await fetchJson(await assertSafeDiscoveryUrl(meta.registration_endpoint, serverUrl), {
      body: {
        client_name: this.clientName,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        application_type: 'native',
      },
      signal,
    });
    if (!res.ok) throw new Error(`Dynamic client registration failed (HTTP ${res.status}, ${oauthErrorCode(res.json)})`);
    if (!isRecord(res.json) || typeof res.json.client_id !== 'string' || !res.json.client_id) {
      throw new Error('Dynamic client registration response did not contain client_id');
    }
    return {
      clientId: res.json.client_id,
      clientSecret: typeof res.json.client_secret === 'string' && res.json.client_secret ? res.json.client_secret : undefined,
    };
  }
}
