import { mockMcp } from './fixtures/mcp/mock.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withProvider } from './helpers.js';

// Synthetic rows based on ds 0.1.11 docs/prices.md and docs/choosing-the-source.md.
// No live prices, private feeds, browser requests or tool executions.
test('ds pricing preserves sellers, native BDT and the exact public suffix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ds-test-'));
  try {
    const file = join(dir, 'pricing.json');
    await writeFile(file, JSON.stringify({
      bd: [{ register: 'other.com', prices: { regular: 99 } }],
      'com.bd': [
        { register: 'sample.com', prices: { regular: 9, renew: 10, transfer: 8 } },
        { register: 'sample.net', prices: { regular: 5, renew: 6, transfer: 7 },
          quoted: { currency: 'BDT', regular: 555, renew: 666, as_of: '2026-09-12' } },
        { register: 'sample.org', prices: { regular: null } },
      ],
      com: [{ register: 'sample.net', prices: { regular: 1 }, quoted: { currency: 'malformed' } }],
    }));
    let calls = 0;
    await withProvider('ds-pricing', () => { calls++; return Response.json({}); }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.com.bd' });
      const [a, b] = comparison.quotes;
      assert.equal(comparison.quotes.length, 2);
      assert.equal(a.registrar, 'ds-pricing');
      assert.equal(a.exact, false);
      assert.deepEqual([a.seller, a.currency, a.registrationCost, a.transferCost], ['sample.com', 'USD', 9, 8]);
      assert.deepEqual([b.seller, b.currency, b.registrationCost, b.renewalCost, b.transferCost],
        ['sample.net', 'BDT', 555, 666, undefined]);
      assert.match(b.note, /2026-09-12/);
      assert.equal(comparison.cheapestQuote, null);
      assert.equal(comparison.consensusAvailable, null);
      const invalid = await call('compare_domain_prices', { domain: 'sample.com' });
      assert.equal(invalid.comparison.quotes.length, 0);
      assert.equal(invalid.coverage.partial, true);
      assert.ok(!JSON.stringify(invalid).includes(file));
    }, { DS_PRICING_FILE: file });
    assert.equal(calls, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Standby row fields from https://apify.com/forgekit/bulk-domain-availability-rdap-matrix.
// Synthetic wrapper and schema. This fixture does not validate a paid MCP server.
test('ForgeKit uses only pinned Standby tools, separates missing registrations and rejects omitted names', async () => {
  const requests: Request[] = [];
  const args: unknown[] = [];
  const peer = mockMcp({
    check_domain_availability: input => {
      args.push(input);
      return { results: [
        { domain: 'sample.net', availability: 'registered', checkMethod: 'rdap+dns' },
        { domain: 'sample.com', availability: 'available', checkMethod: 'rdap' },
      ] };
    },
    check_tld_matrix: input => {
      args.push(input);
      return [{ domain: 'sample.com', availability: 'available', checkMethod: 'rdap' }];
    },
  }, { check_tld_matrix: { type: 'object', properties: { brandNames: {}, tlds: {} } } });
  await withProvider('forgekit', req => { requests.push(req); return peer(req); }, async call => {
    const domains = ['sample.com', 'sample.net', 'sample.org'];
    const data = await call('assess_domain_candidates', { query: 'sample', domains });
    const signal = (domain: string) => data.ranking.find((row: any) => row.domain === domain).availabilitySignals[0];
    assert.equal(signal('sample.com').source, 'forgekit');
    assert.equal(signal('sample.com').available, null);
    assert.equal(signal('sample.net').available, false);
    assert.equal(signal('sample.org').status, 'failed');
    assert.equal(data.coverage.partial, true);
    const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com'], maxResults: 1 });
    assert.deepEqual(results[0].suggestedBy, ['forgekit']);
    assert.equal(results[0].availability, null);
    assert.deepEqual(args[0], { domains });
    assert.deepEqual(args[1], { brandNames: ['sample'], tlds: ['com'] });
    assert.ok(requests.every(req => req.headers.get('authorization') === 'Bearer fixture' &&
      req.url === 'https://forgekit--bulk-domain-availability-rdap-matrix.apify.actor/mcp'));
    assert.equal(requests.filter(req => req.method === 'DELETE').length, 3);
  });
});
