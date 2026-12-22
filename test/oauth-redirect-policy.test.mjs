import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function startBridge(t, hosts = '') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-redirect-policy-'));
  const statePath = path.join(directory, 'state.json');
  const legacyUri = 'https://unlisted.example/callback';
  await fs.writeFile(statePath, JSON.stringify({
    clients: [{
      clientId: 'legacy-test-client',
      clientName: 'Previously registered client',
      redirectUris: [legacyUri],
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      tokenEndpointAuthMethod: 'none',
      createdAt: Math.floor(Date.now() / 1000)
    }],
    sessions: []
  }));

  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_HOST: '127.0.0.1',
      MCP_HTTP_PORT: String(port),
      MCP_HTTP_PATH: '/mcp',
      MCP_OAUTH_HTTP_PATH: '',
      MCP_HTTP_STATELESS: 'true',
      MCP_PUBLIC_BASE_URL: origin,
      MCP_RESOURCE_URL: '',
      MCP_RESOURCE_METADATA_URL: '',
      MCP_AUTHORIZATION_SERVERS: '',
      MCP_OAUTH_BRIDGE_ISSUER: '',
      MCP_OAUTH_BRIDGE_REDIRECT_URI: '',
      MCP_OAUTH_BRIDGE_ENABLED: 'true',
      MCP_OAUTH_BRIDGE_MICROSOFT_CLIENT_TYPE: 'public',
      MCP_TOKEN_AUDIENCE: 'api://test-mcp-app',
      MCP_AUTHORIZATION_SCOPES: 'api://test-mcp-app/access_as_user',
      MCP_REQUIRED_TOKEN_SCOPES: 'access_as_user',
      MCP_INBOUND_AUTH_DISABLED: 'false',
      MCP_AUDIT_LOG_ENABLED: 'false',
      MCP_OAUTH_BRIDGE_STATE_PATH: statePath,
      MCP_OAUTH_REDIRECT_HOSTS: hosts,
      MS_TENANT_ID: 'tenant-id',
      MS_CLIENT_ID: 'test-api-client-id',
      MS_CLIENT_SECRET: 'test-only-secret',
      MS_PUBLIC_CLIENT_ID: 'test-public-client-id',
      MS_OAUTH_CLIENT_ID: '',
      MS_OAUTH_CLIENT_SECRET: '',
      MS_AUTHORITY_HOST: 'https://login.partner.microsoftonline.cn'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 2_000);
      try { await exited; } finally { clearTimeout(timeout); }
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited: ${stderr}`);
    }
    try {
      if ((await fetch(`${origin}/healthz`)).ok) return { origin, legacyUri, statePath };
    } catch {
      // The process may still be starting.
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${stderr}`);
}

function register(origin, redirectUris) {
  return fetch(`${origin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: redirectUris })
  });
}

function authorize(origin, clientId, redirectUri) {
  const url = new URL(`${origin}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('code_challenge', 'x'.repeat(43));
  url.searchParams.set('code_challenge_method', 'S256');
  return fetch(url, { redirect: 'manual' });
}

test('by default, an unlisted redirect is refused at registration', async t => {
  const { origin, legacyUri, statePath } = await startBridge(t);
  const rejected = await register(origin, [legacyUri]);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, 'invalid_redirect_uri');
  const clients = JSON.parse(await fs.readFile(statePath, 'utf8')).clients;
  assert.equal(clients.length, 1, 'rejected registration never adds a client');
});

test('legacy registered clients are rechecked at authorization', async t => {
  const { origin, legacyUri } = await startBridge(t);
  const legacy = await authorize(origin, 'legacy-test-client', legacyUri);
  assert.equal(legacy.status, 400);
  assert.match((await legacy.json()).error_description, /MCP_OAUTH_REDIRECT_HOSTS/);
});

test('registration preserves loopback and native callbacks, and authorizes a registered loopback', async t => {
  const { origin } = await startBridge(t);
  const callbacks = [
    'http://127.0.0.1:54321/callback',
    'http://localhost:54321/callback',
    'http://[::1]:54321/callback',
    'com.example.app:/oauth2redirect'
  ];
  const accepted = await register(origin, callbacks);
  assert.equal(accepted.status, 201);
  const client = await accepted.json();
  assert.deepEqual(client.redirect_uris, callbacks);
  const redirect = await authorize(origin, client.client_id, callbacks[0]);
  assert.equal(redirect.status, 302);
  assert.match(redirect.headers.get('location'), /^https:\/\/login\.partner\.microsoftonline\.cn\/tenant-id\/oauth2\/v2\.0\/authorize\?/);
  assert.equal((await authorize(origin, client.client_id, 'http://localhost:54322/callback')).status, 400);
});

test('configured HTTPS hosts are normalized and matched exactly or by subdomain', async t => {
  const { origin } = await startBridge(t, 'https://Allowed.Example/callback, *.Trusted.Example, allowed.example');
  const accepted = await register(origin, ['https://allowed.example/cb', 'https://app.trusted.example/cb']);
  assert.equal(accepted.status, 201);
  const client = await accepted.json();
  assert.equal((await authorize(origin, client.client_id, 'https://allowed.example/cb')).status, 302);
  for (const invalid of [
    'https://not-allowed.example/cb',
    'https://trusted.example/cb',
    'http://allowed.example/cb',
    'https://allowed.example/cb#fragment',
    '/relative',
    'javascript:alert(1)',
    'mailto:someone@example.com'
  ]) {
    const response = await register(origin, [invalid]);
    assert.equal(response.status, 400, invalid);
    assert.equal((await response.json()).error, 'invalid_redirect_uri', invalid);
  }
  // A mixed list must not permit registration of only the valid element.
  assert.equal((await register(origin, ['http://127.0.0.1:54321/callback', 'https://unlisted.example/cb'])).status, 400);
});
