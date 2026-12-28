import test from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';

// Synthetic v1 examples from https://who.is/docs/api (normalized registration,
// removed-zone feed and RFC 7807 problem table), containing no real contacts.
const domain = 'sample.com';
const lookup = 'https://api.who.is/v1/domains/' + domain;

test('Who.is uses one authenticated lookup, preserves snapshot age and drops contact data', async () => {
  for (const stale of [true, false]) {
    const stamp = new Date(Date.now() - (stale ? 86400000 : 0)).toISOString();
    const calls: Request[] = [];
    await withProvider('who-is', req => {
      calls.push(req);
      return Response.json({ domain, protocol: 'rdap', snapshot_time: stamp, created: '2000-01-01T00:00:00Z',
        registrar: 'Synthetic', contacts: { registrant: { name: 'discard this' } } });
    }, async call => {
      const data = await call('compare_domain_prices', { domain });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, lookup);
      assert.equal(calls[0].method, 'GET');
      assert.equal(calls[0].headers.get('authorization'), 'Bearer fixture');
      const signal = data.comparison.availabilitySignals[0];
      assert.equal(signal.source, 'who-is');
      assert.equal(signal.upstream, 'rdap');
      assert.equal(signal.status, 'registered');
      assert.equal(signal.checkedAt, stamp);
      assert.equal(data.comparison.consensusAvailable, stale ? null : false);
      assert.doesNotMatch(JSON.stringify(data), /discard this/);
    });
  }
});

test('Who.is handles no record, unsupported lookup, wrong echo and metered throttling', async () => {
  for (const [status, type, expected] of [
    [404, 'domain_not_available', 'unknown'], [404, 'not_found', 'unknown'],
    [422, 'lookup_not_offered', 'unsupported'], [429, 'rate_limited', 'failed'], [200, '', 'failed'],
  ] as const) {
    let calls = 0;
    await withProvider('who-is', () => {
      calls++;
      return Response.json(status === 200 ? { domain: 'different.net', protocol: 'whois',
        snapshot_time: new Date().toISOString(), registrar: 'private' } : { type, status, detail: 'private' },
      { status, headers: { 'Retry-After': '60' } });
    }, async call => {
      const data = await call('compare_domain_prices', { domain });
      assert.equal(calls, 1);
      assert.equal(data.comparison.availabilitySignals[0].status, expected);
      assert.equal(data.comparison.consensusAvailable, null);
      assert.doesNotMatch(JSON.stringify(data), /private/);
      if (status === 429) assert.equal(data.coverage.issues[0].retryAfter, 60);
    });
  }
});

test('Who.is shares filtered keywords only to an opted-in single page of zone removals', async () => {
  for (const share of [false, true]) {
    const calls: string[] = [];
    const date = '2026-09-01';
    await withProvider('who-is', req => {
      calls.push(req.url);
      return Response.json({ date, event: 'removed', data: [
        { domain: 'samplecode.com', tld: 'com', zone_date: date },
        { domain: 'samplecode.net', tld: 'net', zone_date: date },
        { domain: 'samplecodebad.com', tld: 'com', zone_date: '2026-01-01' },
      ], pagination: { next_cursor: 'ignore' } });
    }, async call => {
      const data = await call('discover_domain_options', {
        query: 'code sample', tlds: ['com'], maxResults: 4, maxBaseNames: 1, shareBrief: share,
      });
      assert.deepEqual(calls, share ? ['https://api.who.is/v1/domains/zones/removed?limit=4&tld=com&contains=code&contains=sample'] : []);
      const ideas = data.results.filter((r: any) => r.suggestedBy.includes('who-is'));
      assert.equal(ideas.length, share ? 1 : 0);
      if (share) {
        assert.equal(ideas[0].domain, 'samplecode.com');
        assert.equal(ideas[0].availability, null);
        assert.deepEqual(ideas[0].availabilitySignals, []);
      }
    });
  }
});
