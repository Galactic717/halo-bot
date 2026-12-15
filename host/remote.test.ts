// A hosted plugin behind the same calls as one that runs here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MCP_CATALOG } from './catalog.ts';
import { McpManager, remoteSpec, type McpServerSpec } from './mcp.ts';
import { RemoteAuth } from './mcp-oauth.ts';

const spec = (over: Partial<McpServerSpec>): McpServerSpec => ({ id: 'x', name: 'X', description: '', category: 'MCP', command: '', args: [], enabled: true, ...over });

test('an address is found wherever an older build put it, headers and all', () => {
  assert.deepEqual(remoteSpec(spec({ url: 'https://a.example/mcp' })), { id: 'x', url: 'https://a.example/mcp' });
  assert.deepEqual(remoteSpec(spec({ command: 'npx.cmd', args: ['-y', 'mcp-remote', 'https://b.example/mcp', '--header', 'Authorization:Bearer q'] })), {
    id: 'x',
    url: 'https://b.example/mcp',
    headers: { Authorization: 'Bearer q' },
  });
  assert.equal(remoteSpec(spec({ command: 'npx', args: ['-y', 'mcp-sqlite'] })), undefined);
});

test('a key given at install goes into the header that asks for it', () => {
  const github = MCP_CATALOG.find((p) => p.id === 'github')!;
  assert.deepEqual(remoteSpec({ ...github, env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_1' } })!.headers, { Authorization: 'Bearer ghp_1' });
});

test('a hosted server offers its tools, answers a call, and says when it wants a sign-in', async () => {
  let locked = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    if (locked) return void res.writeHead(401, { 'www-authenticate': 'Bearer realm="x"' }).end();
    const { id, method, params } = JSON.parse(raw || '{}') as { id?: number; method?: string; params?: { arguments?: { q?: string } } };
    if (id === undefined) return void res.writeHead(202).end();
    const result =
      method === 'tools/list'
        ? { tools: [{ name: 'find', description: 'Finds', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
        : method === 'tools/call'
          ? { content: [{ type: 'text', text: `found ${params?.arguments?.q}` }] }
          : { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const manager = new McpManager(() => [spec({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` })]);
  try {
    await manager.startAll();
    assert.deepEqual(manager.statuses().map((s) => [s.state, s.toolCount, s.hosted]), [['ready', 1, true]]);
    const [tool] = manager.toolSchemas();
    assert.equal(manager.describe(tool!.name)?.readOnly, true);
    assert.equal((await manager.call(tool!.name, { q: 'tea' })).text, 'found tea');
    locked = true;
    const refused = await manager.call(tool!.name, { q: 'tea' });
    assert.ok(refused.isError);
    assert.match(refused.text, /sign in again/);
    assert.equal(manager.statuses()[0]!.state, 'needs_sign_in');
  } finally {
    manager.stopAll();
    server.close();
    server.closeAllConnections();
  }
});

test('a service from before protected-resource metadata signs people in at its own address', async () => {
  let origin = '';
  const server = createServer(async (req, res) => {
    const json = (body: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    for await (const _ of req) void _;
    if (req.url === '/.well-known/oauth-authorization-server') {
      return json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, code_challenge_methods_supported: ['S256'] });
    }
    if (req.url === '/register') return json({ client_id: 'halo' });
    if (req.url === '/token') return json({ access_token: 'let-me-in', expires_in: 600 });
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const kept = new Map<string, string>();
  const auth = new RemoteAuth({
    vault: { load: (id) => kept.get(id), save: (id, value) => void kept.set(id, value), remove: (id) => void kept.delete(id) },
    clientName: 'Halo Bot',
    openBrowser: (url) => {
      const { searchParams } = new URL(url);
      void fetch(`${searchParams.get('redirect_uri')}?code=c&state=${searchParams.get('state')}`);
    },
  });
  try {
    const remote = { id: 'old', url: `${origin}/v1/mcp` };
    await auth.signIn(remote, {});
    assert.equal(await auth.token(remote), 'let-me-in');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
