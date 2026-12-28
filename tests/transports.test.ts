import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { tools } from '../src/tools.js';

const args = ['--import', 'tsx', '--import', './tests/fixtures/transport.mjs'];
const env = { DOMAIN_PROVIDERS: 'vercel', DOMAIN_PURCHASE_MODE: 'disabled' };
async function verify(client: Client) {
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(t => t.name), tools.map(t => t.name));
  const reply = await client.callTool({
    name: 'compare_domain_prices', arguments: { domain: 'Sample.COM.', providers: ['vercel'] },
  });
  assert.ok(!reply.isError);
  const { comparison, providerStatuses } = JSON.parse((reply.content as any)[0].text);
  assert.equal(comparison.domain, 'sample.com');
  assert.equal(comparison.consensusAvailable, true);
  assert.equal(comparison.cheapestQuote.registrar, 'vercel');
  assert.equal(providerStatuses[0].id, 'vercel');
  const invalid = await client.callTool({
    name: 'compare_domain_prices', arguments: { domain: 'https://private.invalid/' },
  });
  assert.equal(invalid.isError, true);
  assert.doesNotMatch(JSON.stringify(invalid), /private/);
}

test('MCP stdio exposes the same registry and normalized comparison', { timeout: 15000 }, async () => {
  const client = new Client({ name: 'offline', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [...args, 'src/index.ts'], env });
  try {
    await client.connect(transport);
    await verify(client);
  } finally {
    await client.close();
  }
});

test('Streamable HTTP session initializes, lists, compares and terminates', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, [...args, 'src/server-http.ts'], {
    env: { ...env, MCP_PORT: '0', MCP_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const client = new Client({ name: 'offline', version: '1' });
  try {
    const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)?.[0];
    assert.ok(url);
    const malformed = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"private-search":',
    });
    assert.equal(malformed.status, 400);
    assert.doesNotMatch(await malformed.text(), /private-search/);
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);
    assert.ok(transport.sessionId);
    await verify(client);
    const id = transport.sessionId;
    await transport.terminateSession();
    const res = await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': id } });
    assert.equal(res.status, 404);
  } finally {
    await client.close();
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      child.kill('SIGINT');
      await exit;
    }
  }
});
