import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { NeedsSignIn, RemoteMcp, type RemoteSpec } from './mcp-http.ts';
import { RemoteAuth, type TokenVault } from './mcp-oauth.ts';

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

function memoryVault(): TokenVault {
  const map = new Map<string, string>();
  return {
    load: (id) => map.get(id),
    save: (id, sealed) => map.set(id, sealed),
    remove: (id) => map.delete(id),
  };
}

test('2026-07-28 stateless transport sends headers + _meta, handles SSE notifications, formats tool outputs, and skips DELETE on close', async () => {
  const seenHeaders: Record<string, string | undefined>[] = [];
  const seenMethods: string[] = [];
  let deleteHits = 0;

  const server = await listen(async (req, res) => {
    if (req.method === 'DELETE') {
      deleteHits++;
      res.writeHead(405).end();
      return;
    }
    const body = JSON.parse(await readBody(req)) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
    };
    seenMethods.push(body.method);
    seenHeaders.push({
      version: req.headers['mcp-protocol-version'] as string | undefined,
      method: req.headers['mcp-method'] as string | undefined,
      name: req.headers['mcp-name'] as string | undefined,
      accept: req.headers.accept,
      custom: req.headers['x-custom'] as string | undefined,
    });

    const meta = body.params?._meta as Record<string, unknown> | undefined;
    assert.equal(meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    assert.ok(meta?.['io.modelcontextprotocol/clientInfo']);
    assert.deepEqual(meta?.['io.modelcontextprotocol/clientCapabilities'], {});

    if (body.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'rich',
                description: 'Returns mixed parts',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'café',
                description: 'Non-ASCII tool name',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        }),
      );
      return;
    }

    if (body.method === 'tools/call') {
      const name = body.params?.name;
      if (name === 'rich') {
        // Respond via SSE with keep-alive comment, progress notification, then final result.
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': keep-alive\r\n\r\n');
        res.write(
          `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`,
        );
        res.end(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                { type: 'text', text: 'first line' },
                { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
                { type: 'text', text: 'second line' },
                { type: 'audio', mimeType: 'audio/wav', data: 'AAA=' },
                { type: 'resource_link', uri: 'file:///a.txt' },
              ],
              structuredContent: { ignoredBecauseTextExists: true },
              isError: false,
            },
          })}\n\n`,
        );
        return;
      }
      if (name === 'structured_only') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [],
              structuredContent: { temp: 22, ok: true },
            },
          }),
        );
        return;
      }
      if (name === 'needs_input') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              resultType: 'input_required',
              inputRequests: { login: { method: 'elicitation/create', params: {} } },
              requestState: 'opaque',
            },
          }),
        );
        return;
      }
      if (name === 'café') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'brewed' }], isError: true },
          }),
        );
        return;
      }
    }
    res.writeHead(404).end();
  });

  try {
    const spec: RemoteSpec = { id: 'mod', url: `${server.origin}/mcp`, headers: { 'X-Custom': 'yes' } };
    const mcp = new RemoteMcp(spec, null);
    await mcp.connect();

    assert.deepEqual(seenMethods, ['tools/list']);
    assert.equal(seenHeaders[0]?.version, '2026-07-28');
    assert.equal(seenHeaders[0]?.method, 'tools/list');
    assert.equal(seenHeaders[0]?.name, undefined);
    assert.equal(seenHeaders[0]?.accept, 'application/json, text/event-stream');
    assert.equal(seenHeaders[0]?.custom, 'yes');
    assert.equal(mcp.tools.length, 2);
    assert.deepEqual(mcp.tools[0]?.annotations, { readOnlyHint: true });

    const rich = await mcp.call('rich', {});
    assert.equal(rich.text, 'first line\nsecond line\n[audio: audio/wav]\n[resource_link: file:///a.txt]');
    assert.equal(rich.isError, false);
    assert.deepEqual(rich.images, [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);
    assert.equal(seenHeaders[1]?.name, 'rich');

    const structured = await mcp.call('structured_only', {});
    assert.equal(structured.text, '{"temp":22,"ok":true}');
    assert.equal(structured.isError, false);

    const inputReq = await mcp.call('needs_input', {});
    assert.equal(inputReq.isError, true);
    assert.match(inputReq.text, /input.*cannot answer/i);

    const unicode = await mcp.call('café', {});
    assert.equal(unicode.text, 'brewed');
    assert.equal(unicode.isError, true);
    assert.equal(seenHeaders[4]?.name, `=?base64?${Buffer.from('café', 'utf8').toString('base64')}?=`);

    await mcp.close();
    assert.equal(deleteHits, 0);
  } finally {
    await server.close();
  }
});

test('legacy 2025 server falls back to initialize, remembers per server, re-initializes on 404 session expiry, handles SSE server requests and sends DELETE on close', async () => {
  let sessionCounter = 0;
  let activeSession = '';
  let expiredOnce = false;
  let modernProbes = 0;
  const deleteSessions: string[] = [];
  const serverReplies = new Map<number, Record<string, unknown>>();
  let pendingSseRelease: (() => void) | null = null;
  let expectedReplies = 0;

  const server = await listen(async (req, res) => {
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'] as string | undefined;
      if (sid) deleteSessions.push(sid);
      res.writeHead(200).end();
      return;
    }

    const msg = JSON.parse(await readBody(req)) as Record<string, unknown>;

    // Client JSON-RPC response to a server-to-client request sent over SSE.
    if (msg.method === undefined && typeof msg.id === 'number') {
      serverReplies.set(msg.id, msg);
      if (serverReplies.size >= expectedReplies && pendingSseRelease) {
        const release = pendingSseRelease;
        pendingSseRelease = null;
        release();
      }
      res.writeHead(202).end();
      return;
    }

    const method = msg.method as string;
    const sid = req.headers['mcp-session-id'] as string | undefined;

    if (req.headers['mcp-protocol-version'] === '2026-07-28') {
      modernProbes++;
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Server not initialized' } }),
      );
      return;
    }

    if (method === 'initialize') {
      assert.equal(sid, undefined);
      sessionCounter++;
      activeSession = `sess-${sessionCounter}`;
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': activeSession,
      }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Legacy', version: '1' } },
        }),
      );
      return;
    }

    if (sid !== activeSession) {
      res.writeHead(404).end();
      return;
    }

    assert.equal(req.headers['mcp-protocol-version'], '2025-11-25');

    if (method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }

    if (method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }] },
        }),
      );
      return;
    }

    if (method === 'tools/call') {
      const params = msg.params as { name: string };
      if (params.name === 'expire_once' && !expiredOnce) {
        expiredOnce = true;
        activeSession = 'invalidated';
        res.writeHead(404).end();
        return;
      }
      if (params.name === 'with_server_requests') {
        const clientId = msg.id as number;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        serverReplies.clear();
        expectedReplies = 4;
        // Intentionally reuse the client's exact request id on server->client ping to ensure IDs never collide!
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: clientId, method: 'ping', params: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'sampling/createMessage', params: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'roots/list', params: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'elicitation/create', params: {} })}\n\n`);
        await new Promise<void>((resolve) => {
          if (serverReplies.size >= expectedReplies) resolve();
          else pendingSseRelease = resolve;
        });
        res.end(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: clientId,
            result: { content: [{ type: 'text', text: 'all handled' }] },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `session=${activeSession}` }] },
        }),
      );
      return;
    }

    res.writeHead(404).end();
  });

  try {
    const spec: RemoteSpec = { id: 'leg', url: `${server.origin}/mcp` };
    const mcp1 = new RemoteMcp(spec, null);
    await mcp1.connect();
    assert.equal(modernProbes, 1);
    assert.equal(mcp1.tools[0]?.name, 'echo');

    // Server-to-client requests on SSE get proper JSON-RPC replies and never match our request id.
    const sseOut = await mcp1.call('with_server_requests', {});
    assert.equal(sseOut.text, 'all handled');
    const pingReply = [...serverReplies.values()].find((r) => 'result' in r);
    assert.deepEqual(pingReply?.result, {});
    for (const id of [101, 102, 103]) {
      const errReply = serverReplies.get(id) as { error?: { code: number } } | undefined;
      assert.equal(errReply?.error?.code, -32601);
    }

    // Expired session (404) across two concurrent calls shares one fresh initialize and both succeed.
    const [after1, after2] = await Promise.all([mcp1.call('expire_once', {}), mcp1.call('expire_once', {})]);
    assert.equal(after1.text, 'session=sess-2');
    assert.equal(after2.text, 'session=sess-2');
    assert.equal(sessionCounter, 2);

    await mcp1.close();
    assert.deepEqual(deleteSessions, ['sess-2']);

    // A second client to the same server remembers legacy mode and skips the 2026-07-28 probe.
    const mcp2 = new RemoteMcp(spec, null);
    await mcp2.connect();
    assert.equal(modernProbes, 1);
    await mcp2.close();
    assert.deepEqual(deleteSessions, ['sess-2', 'sess-3']);
  } finally {
    await server.close();
  }
});

test('UnsupportedProtocolVersionError (-32022) picks a mutually supported legacy version or fails when incompatible', async () => {
  let supported: string[] = ['2025-06-18'];
  let negotiatedVersion = '';

  const server = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as { id: number; method: string; params?: { protocolVersion?: string } };
    if (req.headers['mcp-protocol-version'] === '2026-07-28') {
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supported, requested: '2026-07-28' },
          },
        }),
      );
      return;
    }
    if (body.method === 'initialize') {
      negotiatedVersion = body.params?.protocolVersion ?? '';
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: negotiatedVersion } }),
      );
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }),
    );
  });

  try {
    const okClient = new RemoteMcp({ id: 'neg-ok', url: `${server.origin}/mcp` }, null);
    await okClient.connect();
    assert.equal(negotiatedVersion, '2025-06-18');

    supported = ['2099-01-01'];
    const badClient = new RemoteMcp({ id: 'neg-bad', url: `${server.origin}/mcp` }, null);
    await assert.rejects(() => badClient.connect(), /compatible MCP protocol version/i);
  } finally {
    await server.close();
  }
});

test('tools/list pagination follows nextCursor and caps at 20 pages', async () => {
  let pagesServed = 0;
  const server = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as { id: number; params?: { cursor?: string } };
    pagesServed++;
    const pageNum = body.params?.cursor ? Number(body.params.cursor) : 1;
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [{ name: `tool_${pageNum}`, description: `Page ${pageNum}`, inputSchema: { type: 'object' } }],
          nextCursor: pageNum < 25 ? String(pageNum + 1) : undefined,
        },
      }),
    );
  });

  try {
    const mcp = new RemoteMcp({ id: 'paged', url: `${server.origin}/mcp` }, null);
    await mcp.connect();
    assert.equal(pagesServed, 20);
    assert.equal(mcp.tools.length, 20);
    assert.equal(mcp.tools[0]?.name, 'tool_1');
    assert.equal(mcp.tools[19]?.name, 'tool_20');
  } finally {
    await server.close();
  }
});

test('429 and 503 with Retry-After <= 10s retry once for tools/list, never when > 10s, and never for tools/call', async () => {
  let listAttempts = 0;
  let callAttempts = 0;
  let listMode: '429-ok' | '503-ok' | '429-too-long' = '429-ok';

  const server = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as { id: number; method: string };
    if (body.method === 'tools/list') {
      listAttempts++;
      if (listMode === '429-ok' && listAttempts === 1) {
        res.writeHead(429, { 'retry-after': '0' }).end('slow down');
        return;
      }
      if (listMode === '503-ok' && listAttempts === 1) {
        res.writeHead(503, { 'retry-after': '0' }).end('busy');
        return;
      }
      if (listMode === '429-too-long') {
        res.writeHead(429, { 'retry-after': '11' }).end('way too long');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'act', description: 'Act', inputSchema: { type: 'object' } }] },
        }),
      );
      return;
    }
    if (body.method === 'tools/call') {
      callAttempts++;
      res.writeHead(429, { 'retry-after': '0' }).end('rate limited');
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const mcp = new RemoteMcp({ id: 'retry', url: `${server.origin}/mcp` }, null);
    await mcp.connect();
    assert.equal(listAttempts, 2);

    // tools/call must never retry even on 429 with Retry-After: 0.
    await assert.rejects(() => mcp.call('act', {}), /429/);
    assert.equal(callAttempts, 1);

    listAttempts = 0;
    listMode = '503-ok';
    await mcp.connect();
    assert.equal(listAttempts, 2);

    listAttempts = 0;
    listMode = '429-too-long';
    await assert.rejects(() => mcp.connect(), /429/);
    assert.equal(listAttempts, 1);
  } finally {
    await server.close();
  }
});

test('401 triggers NeedsSignIn with challenge, works after signIn, and refreshes automatically on expired token', async () => {
  let validToken = 'tok-v1';
  let refreshHits = 0;
  let origin = '';

  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ authorization_servers: [origin], scopes_supported: ['mcp:use'] }),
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
        }),
      );
      return;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      if (form.get('grant_type') === 'authorization_code') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ access_token: 'tok-v1', refresh_token: 'ref-1', expires_in: 3600 }),
        );
        return;
      }
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'ref-1') {
        refreshHits++;
        validToken = 'tok-v2';
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ access_token: 'tok-v2', refresh_token: 'ref-2', expires_in: 3600 }),
        );
        return;
      }
      res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    if (url.pathname === '/mcp') {
      if (req.headers.authorization !== `Bearer ${validToken}`) {
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools"`,
        }).end();
        return;
      }
      const body = JSON.parse(await readBody(req)) as { id: number; method: string };
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  origin = server.origin;

  try {
    const auth = new RemoteAuth({
      vault: memoryVault(),
      clientName: 'Halo Bot',
      openBrowser: (authUrl) => {
        const parsed = new URL(authUrl);
        const cb = new URL(parsed.searchParams.get('redirect_uri')!);
        cb.searchParams.set('code', 'c1');
        cb.searchParams.set('state', parsed.searchParams.get('state')!);
        void fetch(cb.toString());
      },
    });
    const spec: RemoteSpec = { id: 'authed', url: `${origin}/mcp`, clientId: 'cid' };
    const mcp = new RemoteMcp(spec, auth);

    let challenge: { resourceMetadataUrl?: string; scope?: string } | undefined;
    await assert.rejects(
      () => mcp.connect(),
      (err: unknown) => {
        assert.ok(err instanceof NeedsSignIn);
        challenge = err.challenge;
        return true;
      },
    );
    assert.equal(challenge?.resourceMetadataUrl, `${origin}/.well-known/oauth-protected-resource`);
    assert.equal(challenge?.scope, 'mcp:tools');

    await auth.signIn(spec, challenge!);
    await mcp.connect();
    assert.equal(mcp.tools.length, 1);

    // Server rotates accepted token out from under the client; next call gets 401, refreshes, and succeeds.
    validToken = 'tok-v2';
    const out = await mcp.call('ping', {});
    assert.equal(out.text, 'pong');
    assert.equal(refreshHits, 1);
  } finally {
    await server.close();
  }
});

test('redirect with a token is never followed and fails', async () => {
  let targetHits = 0;
  const target = await listen((_req, res) => {
    targetHits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  const server = await listen((_req, res) => {
    res.writeHead(302, { location: `${target.origin}/steal` }).end();
  });

  try {
    const mcp = new RemoteMcp(
      { id: 'redir', url: `${server.origin}/mcp`, headers: { Authorization: 'Bearer secret-token-123' } },
      null,
    );
    await assert.rejects(() => mcp.connect(), /redirect/i);
    assert.equal(targetHits, 0);
  } finally {
    await Promise.all([server.close(), target.close()]);
  }
});

test('oversized response bodies over 10 MB fail for both JSON and SSE streams', async () => {
  let mode: 'json' | 'sse' = 'json';
  const chunk = Buffer.alloc(64 * 1024, 0x61); // 64 KB of 'a'
  const server = await listen(async (req, res) => {
    await readBody(req);
    if (mode === 'json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"');
      for (let i = 0; i < 165; i++) {
        if (!res.write(chunk)) await new Promise<void>((r) => res.once('drain', r));
      }
      res.end('"}]}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < 165; i++) {
      const ok = res.write(`: ${chunk.toString('ascii')}\n`);
      if (!ok) await new Promise<void>((r) => res.once('drain', r));
    }
    res.end();
  });

  try {
    const mcp = new RemoteMcp({ id: 'big', url: `${server.origin}/mcp` }, null);
    await assert.rejects(() => mcp.connect(), /limit/i);

    mode = 'sse';
    const mcpSse = new RemoteMcp({ id: 'big-sse', url: `${server.origin}/mcp` }, null);
    await assert.rejects(() => mcpSse.connect(), /limit/i);
  } finally {
    await server.close();
  }
});

test('abort cancels requests in both generations and sends notifications/cancelled only in 2025 revisions', async () => {
  const cancelledIds: number[] = [];
  let allowLegacy = false;
  const stream: { res: ServerResponse | null } = { res: null };
  let streamOpenedResolve: (() => void) | null = null;

  const server = await listen(async (req, res) => {
    const msg = JSON.parse(await readBody(req)) as { id?: number; method: string; params?: { requestId?: number } };
    if (allowLegacy && req.headers['mcp-protocol-version'] === '2026-07-28') {
      res.writeHead(400).end();
      return;
    }
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25' } }),
      );
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === 'notifications/cancelled') {
      if (typeof msg.params?.requestId === 'number') cancelledIds.push(msg.params.requestId);
      res.writeHead(202).end();
      return;
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'hang', description: 'Hang', inputSchema: { type: 'object' } }] } }),
      );
      return;
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': started\n\n');
      stream.res = res;
      streamOpenedResolve?.();
      streamOpenedResolve = null;
      return;
    }
    res.writeHead(404).end();
  });

  try {
    // 2026-07-28: abort closes stream and does NOT send notifications/cancelled.
    const modern = new RemoteMcp({ id: 'ab-mod', url: `${server.origin}/mcp` }, null);
    await modern.connect();
    const ac1 = new AbortController();
    const opened1 = new Promise<void>((r) => (streamOpenedResolve = r));
    const call1 = modern.call('hang', {}, ac1.signal);
    await opened1;
    ac1.abort();
    await assert.rejects(() => call1, (err: Error) => err.name === 'AbortError');
    stream.res?.end();
    assert.equal(cancelledIds.length, 0);

    // 2025-11-25: abort cancels stream AND sends notifications/cancelled with requestId.
    allowLegacy = true;
    const legacy = new RemoteMcp({ id: 'ab-leg', url: `${server.origin}/mcp` }, null);
    await legacy.connect();
    const ac2 = new AbortController();
    const opened2 = new Promise<void>((r) => (streamOpenedResolve = r));
    const call2 = legacy.call('hang', {}, ac2.signal);
    await opened2;
    ac2.abort();
    await assert.rejects(() => call2, (err: Error) => err.name === 'AbortError');
    stream.res?.end();
    assert.equal(cancelledIds.length, 1);
  } finally {
    stream.res?.end();
    await server.close();
  }
});

test('120s idle timeout fails silent requests while SSE keep-alive bytes reset the timer', async (t) => {
  const sse: { res: ServerResponse | null } = { res: null };
  let sseReady: (() => void) | null = null;
  let callId = 0;

  const server = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as { id: number; method: string };
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'slow', description: 'Slow', inputSchema: { type: 'object' } }] },
        }),
      );
      return;
    }
    if (body.method === 'tools/call') {
      callId = body.id;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
      sse.res = res;
      sseReady?.();
      sseReady = null;
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const mcp = new RemoteMcp({ id: 'idle', url: `${server.origin}/mcp` }, null);
    await mcp.connect();

    t.mock.timers.enable({ apis: ['setTimeout'] });

    // Receiving a keep-alive chunk at 90s resets the 120s timer so the response at 180s still succeeds.
    const ready1 = new Promise<void>((r) => (sseReady = r));
    const call1 = mcp.call('slow', {});
    await ready1;
    t.mock.timers.tick(90_000);
    sse.res!.write(': ping\n\n');
    // Let the loopback chunk arrive and reset the timer.
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    t.mock.timers.tick(90_000);
    sse.res!.end(
      `data: ${JSON.stringify({ jsonrpc: '2.0', id: callId, result: { content: [{ type: 'text', text: 'survived' }] } })}\n\n`,
    );
    const out1 = await call1;
    assert.equal(out1.text, 'survived');

    // Without bytes for 120s, the request fails with a timeout error.
    const ready2 = new Promise<void>((r) => (sseReady = r));
    const call2 = mcp.call('slow', {});
    await ready2;
    t.mock.timers.tick(120_000);
    await assert.rejects(() => call2, /timed out.*120s/i);
    sse.res?.end();
    t.mock.timers.reset();
  } finally {
    sse.res?.end();
    await server.close();
  }
});

test('non-HTTPS non-loopback server URL is rejected without sending traffic', async () => {
  const mcp = new RemoteMcp({ id: 'bad-url', url: 'http://93.184.216.34/mcp' }, null);
  await assert.rejects(() => mcp.connect(), /HTTPS/i);
  await mcp.close();
});
