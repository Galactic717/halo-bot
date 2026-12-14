import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  parseWwwAuthenticate,
  RemoteAuth,
  type RemoteSpec,
  type TokenVault,
} from './mcp-oauth.ts';

function memoryVault(opts?: { onSave?: (serverId: string, sealed: string) => void }): {
  vault: TokenVault;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  return {
    store,
    vault: {
      load: (id) => store.get(id),
      save: (id, sealed) => {
        opts?.onSave?.(id, sealed);
        store.set(id, sealed);
      },
      remove: (id) => {
        store.delete(id);
      },
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<{
  origin: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

test('WWW-Authenticate parser handles multiple challenges, quoted commas and unquoted params', () => {
  const parsed = parseWwwAuthenticate(
    'Basic realm="other", Bearer realm="mcp", resource_metadata="https://mcp.example/meta?a=1,b=2", scope="files:read files:write"',
  );
  assert.equal(parsed.resourceMetadataUrl, 'https://mcp.example/meta?a=1,b=2');
  assert.equal(parsed.scope, 'files:read files:write');

  const unquoted = parseWwwAuthenticate('bearer scope=read');
  assert.equal(unquoted.scope, 'read');
  assert.equal(unquoted.resourceMetadataUrl, undefined);
});

test('full OAuth sign-in discovers metadata, registers dynamically, enforces PKCE S256 + RFC 8707 + RFC 9207, serves loopback HTML and revokes on signOut', async () => {
  const seen = {
    dcrBody: null as Record<string, unknown> | null,
    authParams: null as URLSearchParams | null,
    tokenBody: null as URLSearchParams | null,
    revocations: [] as string[],
    otherPathStatus: 0,
    postCallbackStatus: 0,
    callbackStatus: 0,
    callbackHtml: '',
    callbackOrigin: '',
  };

  let authOrigin = '';
  const authServer = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', authOrigin);
    if (url.pathname === '/.well-known/oauth-authorization-server/tenant1') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: `${authOrigin}/tenant1`,
          authorization_endpoint: `${authOrigin}/tenant1/authorize`,
          token_endpoint: `${authOrigin}/tenant1/token`,
          registration_endpoint: `${authOrigin}/tenant1/register`,
          revocation_endpoint: `${authOrigin}/tenant1/revoke`,
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        }),
      );
      return;
    }
    if (url.pathname === '/tenant1/register' && req.method === 'POST') {
      seen.dcrBody = JSON.parse(await readBody(req)) as Record<string, unknown>;
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({ client_id: 'dyn-client-1', token_endpoint_auth_method: 'none' }),
      );
      return;
    }
    if (url.pathname === '/tenant1/token' && req.method === 'POST') {
      const params = new URLSearchParams(await readBody(req));
      seen.tokenBody = params;
      const expectedChallenge = createHash('sha256')
        .update(params.get('code_verifier') ?? '')
        .digest('base64url');
      assert.equal(expectedChallenge, seen.authParams?.get('code_challenge'));
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          access_token: 'access-tok-1',
          refresh_token: 'refresh-tok-1',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      );
      return;
    }
    if (url.pathname === '/tenant1/revoke' && req.method === 'POST') {
      const params = new URLSearchParams(await readBody(req));
      seen.revocations.push(`${params.get('token_type_hint')}:${params.get('token')}`);
      res.writeHead(200).end();
      return;
    }
    res.writeHead(404).end();
  });
  authOrigin = authServer.origin;

  let mcpOrigin = '';
  const mcpServer = await listen((req, res) => {
    const url = new URL(req.url ?? '/', mcpOrigin);
    if (url.pathname === '/.well-known/oauth-protected-resource/sub/mcp') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          resource: `${mcpOrigin}/sub/mcp`,
          authorization_servers: [`${authOrigin}/tenant1`],
          scopes_supported: ['tools:read', 'tools:run'],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  mcpOrigin = mcpServer.origin;

  try {
    const { vault, store } = memoryVault();
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        const parsed = new URL(authUrl);
        seen.authParams = parsed.searchParams;
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        seen.callbackOrigin = new URL(redirectUri).origin;
        // Exercise 404 on wrong path and wrong method before delivering the real callback.
        void (async () => {
          const wrongPath = await fetch(`${seen.callbackOrigin}/favicon.ico`);
          seen.otherPathStatus = wrongPath.status;
          const wrongMethod = await fetch(redirectUri, { method: 'POST' });
          seen.postCallbackStatus = wrongMethod.status;
          const cbUrl = new URL(redirectUri);
          cbUrl.searchParams.set('code', 'auth-code-123');
          cbUrl.searchParams.set('state', state);
          cbUrl.searchParams.set('iss', `${authOrigin}/tenant1`);
          const cbRes = await fetch(cbUrl.toString());
          seen.callbackStatus = cbRes.status;
          seen.callbackHtml = await cbRes.text();
        })();
      },
    });

    const spec: RemoteSpec = { id: 'srv-1', url: `${mcpOrigin}/sub/mcp` };
    await auth.signIn(spec, {});

    assert.equal(seen.dcrBody?.client_name, 'Halo Bot');
    assert.equal(seen.dcrBody?.application_type, 'native');
    assert.deepEqual(seen.dcrBody?.grant_types, ['authorization_code', 'refresh_token']);
    assert.equal(seen.authParams?.get('response_type'), 'code');
    assert.equal(seen.authParams?.get('code_challenge_method'), 'S256');
    assert.equal(seen.authParams?.get('resource'), `${mcpOrigin}/sub/mcp`);
    assert.equal(seen.authParams?.get('scope'), 'tools:read tools:run');
    assert.equal(seen.tokenBody?.get('resource'), `${mcpOrigin}/sub/mcp`);
    assert.equal(seen.tokenBody?.get('grant_type'), 'authorization_code');
    assert.equal(seen.otherPathStatus, 404);
    assert.equal(seen.postCallbackStatus, 404);
    assert.equal(seen.callbackStatus, 200);
    assert.match(seen.callbackHtml, /close this window/i);

    // The loopback listener must be closed once sign-in finishes.
    await assert.rejects(() => fetch(`${seen.callbackOrigin}/callback`));

    assert.equal(await auth.token(spec), 'access-tok-1');
    // A token issued for one origin must never be handed out for a different origin.
    assert.equal(await auth.token({ id: 'srv-1', url: `${authOrigin}/sub/mcp` }), undefined);

    await auth.signOut(spec);
    assert.deepEqual(seen.revocations, ['refresh_token:refresh-tok-1', 'access_token:access-tok-1']);
    assert.equal(store.has('srv-1'), false);
    assert.equal(await auth.token(spec), undefined);
  } finally {
    await Promise.all([authServer.close(), mcpServer.close()]);
  }
});

test('discovery falls back from path-specific PRM to root and uses OIDC path-appended AS metadata, prioritizing challenge scope and configured clientId', async () => {
  const seen = { dcrHits: 0, authParams: null as URLSearchParams | null, tokenAuth: '' };
  let origin = '';
  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource/api/mcp') {
      // Simulate an SPA returning HTML 200 for the path-specific well-known; client should fall back to root.
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html>not json</html>');
      return;
    }
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          authorization_servers: [`${origin}/org/a`],
          scopes_supported: ['default:scope'],
        }),
      );
      return;
    }
    if (url.pathname === '/org/a/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: `${origin}/org/a`,
          authorization_endpoint: `${origin}/org/a/auth`,
          token_endpoint: `${origin}/org/a/token`,
          registration_endpoint: `${origin}/org/a/register`,
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        }),
      );
      return;
    }
    if (url.pathname === '/org/a/register') {
      seen.dcrHits++;
      res.writeHead(500).end();
      return;
    }
    if (url.pathname === '/org/a/token' && req.method === 'POST') {
      seen.tokenAuth = req.headers.authorization ?? '';
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ access_token: 'tok-pre', expires_in: 300 }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        const parsed = new URL(authUrl);
        seen.authParams = parsed.searchParams;
        const cb = new URL(parsed.searchParams.get('redirect_uri')!);
        cb.searchParams.set('code', 'c1');
        cb.searchParams.set('state', parsed.searchParams.get('state')!);
        void fetch(cb.toString());
      },
    });
    const spec: RemoteSpec = {
      id: 'pre',
      url: `${origin}/api/mcp`,
      clientId: 'configured-id',
      clientSecret: 'configured-secret',
    };
    await auth.signIn(spec, { scope: 'stepup:write' });
    assert.equal(seen.dcrHits, 0);
    assert.equal(seen.authParams?.get('client_id'), 'configured-id');
    assert.equal(seen.authParams?.get('scope'), 'stepup:write');
    assert.equal(
      seen.tokenAuth,
      `Basic ${Buffer.from('configured-id:configured-secret').toString('base64')}`,
    );
    assert.equal(await auth.token(spec), 'tok-pre');
  } finally {
    await server.close();
  }
});

test('missing registration_endpoint with no clientId fails with a clear message even when CIMD is advertised', async () => {
  let origin = '';
  const server = await listen((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ authorization_servers: [origin] }),
      );
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/auth`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ['S256'],
          client_id_metadata_document_supported: true,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    let opened = false;
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: () => {
        opened = true;
      },
    });
    await assert.rejects(
      () => auth.signIn({ id: 'no-dcr', url: `${origin}/mcp` }, {}),
      /clientId/i,
    );
    assert.equal(opened, false);
  } finally {
    await server.close();
  }
});

test('refresh rotates single-use refresh tokens, shares one request across concurrent callers, stores before use, and proactively refreshes within 60s', async () => {
  let activeRefresh = 'rt-1';
  let refreshCount = 0;
  let origin = '';
  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      refreshCount++;
      // Small delay ensures two concurrent callers overlap while the refresh is in flight.
      await new Promise((r) => setTimeout(r, 40));
      if (form.get('refresh_token') !== activeRefresh) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      assert.equal(form.get('resource'), `${origin}/mcp`);
      const nextNum = refreshCount + 1;
      activeRefresh = `rt-${nextNum}`;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          access_token: `at-${nextNum}`,
          refresh_token: activeRefresh,
          expires_in: nextNum === 2 ? 30 : 3600,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    let failNextSave = false;
    const savedTokens: string[] = [];
    const { vault, store } = memoryVault({
      onSave: (_id, sealed) => {
        if (failNextSave) throw new Error('disk full');
        const parsed = JSON.parse(sealed) as { refreshToken?: string };
        if (parsed.refreshToken) savedTokens.push(parsed.refreshToken);
      },
    });

    const spec: RemoteSpec = { id: 'rot', url: `${origin}/mcp` };
    store.set(
      'rot',
      JSON.stringify({
        origin,
        resource: `${origin}/mcp`,
        issuer: origin,
        tokenEndpoint: `${origin}/token`,
        clientId: 'cid',
        accessToken: 'at-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    const auth = new RemoteAuth({ vault, clientName: 'Halo Bot', openBrowser: () => {} });

    // Two concurrent callers share one refresh request, while a different origin with the same id gets nothing.
    const [r1, r2, wrongOrigin] = await Promise.all([
      auth.refresh(spec, 'at-1'),
      auth.refresh(spec, 'at-1'),
      auth.refresh({ id: 'rot', url: 'http://127.0.0.1:1/mcp' }, 'at-1'),
    ]);
    assert.equal(r1, 'at-2');
    assert.equal(r2, 'at-2');
    assert.equal(wrongOrigin, undefined);
    assert.equal(refreshCount, 1);
    assert.deepEqual(savedTokens, ['rt-2']);

    // A late caller with the stale rejected token reuses the already-rotated access token without another request.
    assert.equal(await auth.refresh(spec, 'at-1'), 'at-2');
    assert.equal(refreshCount, 1);

    // at-2 expires in 30s (within 60s), so token() proactively refreshes using rt-2 -> rt-3.
    assert.equal(await auth.token(spec), 'at-3');
    assert.equal(refreshCount, 2);
    assert.deepEqual(savedTokens, ['rt-2', 'rt-3']);

    // If vault.save throws, the newly rotated token is never returned for use.
    failNextSave = true;
    const failed = await auth.refresh(spec, 'at-3');
    assert.equal(failed, undefined);
    assert.equal(refreshCount, 3);

    // signOut forgets local tokens even when revocation fails.
    store.set(
      'rot',
      JSON.stringify({
        origin,
        resource: `${origin}/mcp`,
        issuer: origin,
        tokenEndpoint: `${origin}/token`,
        revocationEndpoint: `${origin}/broken-revoke`,
        clientId: 'cid',
        accessToken: 'at-3',
      }),
    );
    await auth.signOut(spec);
    assert.equal(store.has('rot'), false);
  } finally {
    await server.close();
  }
});

test('wrong state rejects sign-in, never exchanges code, and closes listener', async () => {
  let tokenHits = 0;
  let origin = '';
  const server = await listen((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ authorization_servers: [origin] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/auth`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (url.pathname === '/token') {
      tokenHits++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'never' }));
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    let callbackUrl = '';
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        const parsed = new URL(authUrl);
        callbackUrl = parsed.searchParams.get('redirect_uri')!;
        const bad = new URL(callbackUrl);
        bad.searchParams.set('code', 'stolen-code');
        bad.searchParams.set('state', 'wrong-state-value');
        void fetch(bad.toString());
      },
    });
    await assert.rejects(
      () => auth.signIn({ id: 'ws', url: `${origin}/mcp`, clientId: 'cid' }, {}),
      /state/i,
    );
    assert.equal(tokenHits, 0);
    await assert.rejects(() => fetch(callbackUrl));
  } finally {
    await server.close();
  }
});

test('issuer mismatch in AS metadata and on callback iss (RFC 9207) are both rejected', async () => {
  let mode: 'meta-mismatch' | 'callback-missing' | 'callback-mismatch' = 'meta-mismatch';
  let tokenHits = 0;
  let origin = '';
  const server = await listen((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ authorization_servers: [origin] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: mode === 'meta-mismatch' ? 'https://other.example' : origin,
          authorization_endpoint: `${origin}/auth`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        }),
      );
      return;
    }
    if (url.pathname === '/token') {
      tokenHits++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'never' }));
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    let opened = false;
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        opened = true;
        const parsed = new URL(authUrl);
        const cb = new URL(parsed.searchParams.get('redirect_uri')!);
        cb.searchParams.set('code', 'c1');
        cb.searchParams.set('state', parsed.searchParams.get('state')!);
        if (mode === 'callback-mismatch') {
          // Trailing slash differs under RFC 9207 strict string comparison.
          cb.searchParams.set('iss', `${origin}/`);
        }
        void fetch(cb.toString());
      },
    });
    const spec: RemoteSpec = { id: 'iss', url: `${origin}/mcp`, clientId: 'cid' };

    await assert.rejects(() => auth.signIn(spec, {}), /issuer/i);
    assert.equal(opened, false);

    mode = 'callback-missing';
    await assert.rejects(() => auth.signIn(spec, {}), /iss/i);

    mode = 'callback-mismatch';
    await assert.rejects(() => auth.signIn(spec, {}), /issuer/i);
    assert.equal(tokenHits, 0);
  } finally {
    await server.close();
  }
});

test('missing PKCE S256 support in AS metadata is refused before opening browser', async () => {
  let methods: string[] | undefined = undefined;
  let origin = '';
  const server = await listen((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ authorization_servers: [origin] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/auth`,
          token_endpoint: `${origin}/token`,
          ...(methods ? { code_challenge_methods_supported: methods } : {}),
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    let opened = false;
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: () => {
        opened = true;
      },
    });
    const spec: RemoteSpec = { id: 'no-pkce', url: `${origin}/mcp`, clientId: 'cid' };

    await assert.rejects(() => auth.signIn(spec, {}), /S256/i);
    methods = ['plain'];
    await assert.rejects(() => auth.signIn(spec, {}), /S256/i);
    assert.equal(opened, false);
  } finally {
    await server.close();
  }
});

test('security: blocks non-HTTPS, LAN SSRF, non-http(s) openBrowser, token redirects, unescaped error HTML and secret leaks', async () => {
  let probeHits = 0;
  const probe = await listen((_req, res) => {
    probeHits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });

  let scenario: 'lan-as' | 'lan-reg' | 'bad-scheme' | 'token-redirect' | 'xss-error' | 'secret-echo' = 'lan-as';
  let origin = '';
  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      const asUrl = scenario === 'lan-as' ? 'https://192.168.1.1' : origin;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ authorization_servers: [asUrl] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: scenario === 'bad-scheme' ? 'javascript:alert(1)' : `${origin}/auth`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: scenario === 'lan-reg' ? 'https://169.254.169.254/latest' : undefined,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (url.pathname === '/token') {
      const raw = await readBody(req);
      if (scenario === 'token-redirect') {
        res.writeHead(302, { location: `${probe.origin}/steal` }).end();
        return;
      }
      // Echo the whole form (containing code, code_verifier and client_secret) back as an error body.
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant', error_description: raw }));
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    let opened = false;
    let errorHtmlPromise: Promise<string> | null = null;
    const auth = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        opened = true;
        const parsed = new URL(authUrl);
        const cb = new URL(parsed.searchParams.get('redirect_uri')!);
        cb.searchParams.set('state', parsed.searchParams.get('state')!);
        if (scenario === 'xss-error') {
          cb.searchParams.set('error', 'access_denied');
          cb.searchParams.set('error_description', '<script>alert("xss")</script>');
          errorHtmlPromise = fetch(cb.toString()).then((r) => r.text());
        } else {
          cb.searchParams.set('code', 'SUPER_SECRET_CODE_999');
          void fetch(cb.toString());
        }
      },
    });

    // Plain HTTP on non-loopback host and URLs with embedded credentials are rejected.
    await assert.rejects(() => auth.signIn({ id: 'h', url: 'http://93.184.216.34/mcp' }, {}), /HTTPS/i);
    await assert.rejects(() => auth.signIn({ id: 'u', url: 'https://user:pass@93.184.216.34/mcp' }, {}), /credentials/i);

    // Public server pointing resource_metadata at loopback must never probe loopback.
    await assert.rejects(
      () => auth.signIn({ id: 'p', url: 'https://93.184.216.34/mcp' }, { resourceMetadataUrl: `${probe.origin}/meta` }),
      /loopback/i,
    );
    assert.equal(probeHits, 0);

    // Public server pointing resource_metadata at private LAN IPv4, IPv6 ULA or IPv4-mapped IPv6 is blocked.
    await assert.rejects(
      () => auth.signIn({ id: 'p2', url: 'https://93.184.216.34/mcp' }, { resourceMetadataUrl: 'https://10.0.0.1/meta' }),
      /private/i,
    );
    await assert.rejects(
      () => auth.signIn({ id: 'p3', url: 'https://93.184.216.34/mcp' }, { resourceMetadataUrl: 'https://[fc00::1]/meta' }),
      /private/i,
    );
    await assert.rejects(
      () => auth.signIn({ id: 'p4', url: 'https://93.184.216.34/mcp' }, { resourceMetadataUrl: 'https://[::ffff:192.168.1.1]/meta' }),
      /private/i,
    );

    // Loopback MCP server cannot probe LAN addresses either.
    scenario = 'lan-as';
    await assert.rejects(() => auth.signIn({ id: 'l1', url: `${origin}/mcp`, clientId: 'cid' }, {}), /private/i);
    scenario = 'lan-reg';
    await assert.rejects(() => auth.signIn({ id: 'l2', url: `${origin}/mcp` }, {}), /private/i);

    // Non-http(s) authorization endpoint is refused before openBrowser runs.
    scenario = 'bad-scheme';
    opened = false;
    await assert.rejects(() => auth.signIn({ id: 'bs', url: `${origin}/mcp`, clientId: 'cid' }, {}));
    assert.equal(opened, false);

    // Redirect on token endpoint is not followed.
    scenario = 'token-redirect';
    await assert.rejects(() => auth.signIn({ id: 'tr', url: `${origin}/mcp`, clientId: 'cid' }, {}), /redirect/i);
    assert.equal(probeHits, 0);

    // Error description from auth server is HTML-escaped in the loopback page.
    scenario = 'xss-error';
    await assert.rejects(() => auth.signIn({ id: 'xss', url: `${origin}/mcp`, clientId: 'cid' }, {}), /access_denied/);
    const errorHtml = await errorHtmlPromise!;
    assert.ok(errorHtml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
    assert.equal(errorHtml.includes('<script>'), false);

    // Secrets (code, verifier, client_secret) never appear in thrown error messages.
    scenario = 'secret-echo';
    await assert.rejects(
      () =>
        auth.signIn(
          { id: 'sec', url: `${origin}/mcp`, clientId: 'cid', clientSecret: 'TOP_SECRET_CLIENT_XYZ' },
          {},
        ),
      (err: Error) => {
        assert.equal(err.message.includes('SUPER_SECRET_CODE_999'), false);
        assert.equal(err.message.includes('TOP_SECRET_CLIENT_XYZ'), false);
        assert.equal(err.message.includes('code_verifier'), false);
        return true;
      },
    );
  } finally {
    await Promise.all([server.close(), probe.close()]);
  }
});

test('abort and 5-minute timeout both reject signIn and close the loopback listener', async (t) => {
  let origin = '';
  const server = await listen((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ authorization_servers: [origin] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/auth`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const { vault } = memoryVault();
    const ac = new AbortController();
    let abortRedirectUri = '';
    const authAbort = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        abortRedirectUri = new URL(authUrl).searchParams.get('redirect_uri')!;
        ac.abort();
      },
    });
    await assert.rejects(
      () => authAbort.signIn({ id: 'ab', url: `${origin}/mcp`, clientId: 'cid' }, {}, ac.signal),
      (err: Error) => err.name === 'AbortError',
    );
    await assert.rejects(() => fetch(abortRedirectUri));

    // Verify the 5-minute timeout closes the listener without waiting in real time.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let timeoutRedirectUri = '';
    const authTimeout = new RemoteAuth({
      vault,
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        timeoutRedirectUri = new URL(authUrl).searchParams.get('redirect_uri')!;
        t.mock.timers.tick(5 * 60 * 1000);
      },
    });
    await assert.rejects(
      () => authTimeout.signIn({ id: 'to', url: `${origin}/mcp`, clientId: 'cid' }, {}),
      /timed out/i,
    );
    t.mock.timers.reset();
    await assert.rejects(() => fetch(timeoutRedirectUri));
  } finally {
    await server.close();
  }
});
