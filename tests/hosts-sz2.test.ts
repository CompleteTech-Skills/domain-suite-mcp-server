import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Constructed examples of Resell.biz's LogicBoxes KB 764, 1427, 1948 and
// 1085, the Startreseller Domains and Billing API references, and the shared
// HTTP API price table KB 1029. No customer data.
for (const [id, lookupHost, languageKey] of [
  ['resellbiz', 'domaincheck.httpapi.com', 'RESELLBIZ_IDN_LANGUAGE'],
  ['startreseller', 'httpapi.com', 'STARTRESELLER_IDN_LANGUAGE'],
]) {
  test(id + ' keeps its own account prices and the shared LogicBoxes upstream', async () => {
    const requests: URL[] = [];
    await withProvider(id, async request => {
      const url = new URL(request.url);
      requests.push(url);
      switch (url.pathname) {
        case '/api/domains/available.json':
          return Response.json({
            'sample.com': { status: 'available', costHash: { create: 385, renew: 30, sellingCurrencySymbol: 'NZD' } },
            'other.com': { status: 'regthroughothers' },
          });
        case '/api/domains/idn-available.json':
          return Response.json({ 'xn--caf-dma.com': { status: 'regthroughus' } });
        case '/api/products/reseller-cost-price.json':
          return Response.json({ domcno: { addnewdomain: { 1: 17 }, renewdomain: { 1: 18 } } });
        case '/api/domains/v5/suggest-names.json':
          return Response.json({ 'sample.com': 'available', 'other.net': 'available' });
        case '/api/domains/premium/available.json':
          return Response.json({ 'resale.com': '1650' });
        default: return Response.json({}, { status: 400 });
      }
    }, async call => {
      const { ranking, coverage } = await call('assess_domain_candidates', {
        query: 'sample', domains: ['other.com', 'sample.com', 'miss.com'],
      });
      const row = (domain: string) => ranking.find((value: any) => value.domain === domain);
      const signal = row('sample.com').availabilitySignals[0];
      assert.deepEqual([signal.source, signal.upstream, signal.status], [id, 'logicboxes', 'premium']);
      const quote = row('sample.com').quotes[0];
      assert.deepEqual([quote.exact, quote.registrar, quote.reportedAmount, quote.currency], [true, id, 385, 'NZD']);
      assert.equal(row('sample.com').cheapestQuote, null);
      assert.equal(row('other.com').availability, false);
      const estimate = row('other.com').quotes[0];
      assert.deepEqual([estimate.registrar, estimate.exact, estimate.currency, estimate.registrationCost, estimate.renewalCost],
        [id, false, 'UNKNOWN', 17, 18]);
      assert.equal(row('miss.com').availabilitySignals[0].status, 'failed');
      assert.ok(coverage.partial);

      const { results } = await call('discover_domain_options', {
        query: 'sample', tlds: ['com'], maxBaseNames: 1, maxResults: 1,
      });
      assert.deepEqual(results[0].suggestedBy, [id]);
      const { listings } = await call('search_domain_listings', { query: 'resale', tlds: ['com'] });
      assert.deepEqual(listings.map((item: any) => [item.provider, item.upstream, item.domain, item.price, item.currency]),
        [[id, 'logicboxes', 'resale.com', 1650, 'UNKNOWN']]);
      const { comparison } = await call('compare_domain_prices', { domain: 'café.com' });
      assert.equal(comparison.status, 'registered');
    }, { [languageKey]: 'fr' });
    assert.equal(requests[0].hostname, lookupHost);
    assert.ok(requests.every(url => url.hostname === (url.pathname.endsWith('available.json') ? lookupHost : 'httpapi.com')));
    assert.deepEqual(requests[0].searchParams.getAll('domain-name'), ['other', 'sample', 'miss']);
    assert.ok(requests.every(url => url.searchParams.get('auth-userid') === 'fixture' &&
      url.searchParams.get('api-key') === 'fixture' && url.protocol === 'https:'));
    assert.ok(requests.some(url => url.searchParams.get('idnLanguageCode') === 'fr'));
  });
}
