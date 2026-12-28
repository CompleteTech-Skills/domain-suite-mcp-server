import test from 'node:test';
import assert from 'node:assert/strict';
import { TtlCache } from '../src/cache.js';
import { normalizeDomain, normalizeTld, splitDomain } from '../src/domain-utils.js';
import { chooseQuote, consensus, matchChecks, normalizeQuote } from '../src/evidence.js';
import { Budget, Limits, request } from '../src/http.js';
import { ProviderManager } from '../src/provider-manager.js';
import { defineProvider, result, type SearchProvider } from '../src/providers/base.js';
import { providers, registry } from '../src/registry.js';
import { executeTool } from '../src/tools.js';
import { withProvider } from './helpers.js';

const basic = defineProvider({ id: 'sample', name: 'Sample', upstream: 'sample', credentials: [], batchSize: 2 });
const now = () => new Date().toISOString();
const name = 'sample.com';

test('strict IDNA and public suffix checks before making any requests', async () => {
  assert.equal(normalizeDomain(' CAFÉ。co.uk. '), 'xn--caf-dma.co.uk');
  assert.equal(normalizeTld('.co.nz'), 'co.nz');
  assert.deepEqual(splitDomain('sample.co.jp'), { sld: 'sample', tld: 'co.jp' });
  assert.equal(normalizeDomain('a'.repeat(63) + '.com'), 'a'.repeat(63) + '.com');
  let calls = 0;
  await withProvider('vercel', () => { calls++; return Response.json({}); }, async call => {
    for (const invalid of ['co.uk', 'x.y.co.uk', 'a..net', 'sample.com..', 'https://private.com/', 'sample.com:443',
      'x_.net', 'xn--a.com', 'xn--e28h.com', 'a'.repeat(64) + '.com', '-x.com', 'x-.com', '%61.com', '127.0.0.1']) {
      await assert.rejects(call('assess_domain_candidates', { query: 'sample', domains: [name, invalid] }));
    }
    await assert.rejects(call('discover_domain_options', { query: 'sample', tlds: ['com', 'x.com'] }));
    await assert.rejects(call('compare_domain_prices', { domain: name, url: 'https://example.com' }));
    await assert.rejects(call('compare_domain_prices', { domain: name, providers: ['unknown-service'] }));
  });
  assert.equal(calls, 0);
});

test('conflicting registry results never depend on response order or a count of wrappers', () => {
  const [ok] = matchChecks(basic, [name], [result(name, 'available', 'registry', 'verified')], now());
  const [no] = matchChecks(basic, [name], [result(name, 'registered', 'rdap', 'registrant')], now());
  const [weak] = matchChecks(basic, [name], [result(name, 'available', 'indexed', 'listed')], now());
  const [old] = matchChecks(basic, [name], [result(name, 'available', 'registry', 'expired')], '2000-01-01T00:00:00Z');
  assert.equal(consensus([old.signal, weak.signal]).consensusAvailable, null);
  assert.equal(consensus([weak.signal, no.signal]).consensusAvailable, false);
  assert.equal(consensus([ok.signal]).consensusAvailable, true);
  for (const signals of [[ok.signal, ok.signal, no.signal], [no.signal, ok.signal]]) {
    assert.deepEqual(consensus(signals), { conflict: true, status: 'unknown', consensusAvailable: null });
  }
  const duplicate = matchChecks(basic, [name], [
    result(name, 'available', 'registry', 'first'), result('SAMPLE.COM.', 'reserved', 'registry', 'second'),
  ], now());
  assert.equal(duplicate[0].signal.status, 'failed');
});

test('unknown prices, mixed currency, fees, promotions, units and multi-year terms', () => {
  const one = { currency: 'USD', registrationCost: 14, minimumRegistrationYears: 1 };
  const quote = (data: object, exact = true) => normalizeQuote(basic, { ...one, ...data }, now(), exact, true);
  const standard = quote({});
  for (const incompatible of [{ currency: 'EUR' }, { unit: 'minor' },
    { minimumRegistrationYears: 2, totalInitialCost: 21 }]) {
    assert.equal(chooseQuote([standard, quote(incompatible)]), null);
  }
  for (const bad of [{ currency: '' }, { registrationCost: null }, { registrationCost: '' },
    { registrationCost: Number.NaN }, { minimumRegistrationYears: 2 }, { feesIncluded: false }]) {
    assert.equal(chooseQuote([quote(bad)]), null);
  }
  const plusFee = quote({ registrationCost: 13, mandatoryFees: 2, feesIncluded: false, promotion: 'intro' });
  assert.equal(plusFee.totalInitialCost, 15);
  assert.equal(chooseQuote([plusFee, standard, quote({ registrationCost: 0 }, false)]), standard);
});

test('disabled providers stay offline, including suggestions, estimates and listings', async () => {
  const original = process.env;
  const realFetch = globalThis.fetch;
  let calls = 0;
  process.env = { DOMAIN_PROVIDERS: '', DOMAIN_SHARE_BRIEF: 'true' };
  globalThis.fetch = async () => { calls++; throw Error('unexpected'); };
  try {
    const list: any = await executeTool('list_domain_providers', {});
    assert.equal(list.providerStatuses.length, providers.size);
    const disabled = [...providers.values()].map(p => ({
      ...p, credentials: [], check: async () => { calls++; return []; }, suggest: async () => { calls++; return []; },
      estimate: async () => { calls++; return null; }, resale: async () => { calls++; return []; },
    }));
    const service = new ProviderManager(registry(disabled));
    for (const provider of disabled) {
      const common = { providers: [provider.id], query: 'sample', tlds: ['com'] };
      await executeTool('discover_domain_options', { ...common, maxResults: 1 }, service);
      await executeTool('search_domain_listings', common, service);
    }
    assert.equal(calls, 0);
  } finally { process.env = original; globalThis.fetch = realFetch; }
});

test('missing credentials and private brief are independent from enabled capabilities', async () => {
  let calls = 0;
  await withProvider('cloudflare', () => { calls++; return Response.json({}); }, async call => {
    const value = await call('compare_domain_prices', { domain: name });
    const status = value.providerStatuses[0];
    assert.equal(status.configured, false);
    assert.ok(status.enabled && status.capabilities.includes('suggest'));
    assert.equal(value.coverage.issues[0].reason, 'Missing credentials');
  }, { CLOUDFLARE_API_TOKEN: undefined });
  assert.equal(calls, 0);
  await withProvider('cloudflare', async req => {
    calls++;
    assert.equal(req.method, 'POST');
    return Response.json({ success: true, result: { domains: [] } });
  }, async call => {
    await call('discover_domain_options', { query: 'silent brief', tlds: ['com'] });
  }, { DOMAIN_SHARE_BRIEF: 'false' });
  assert.equal(calls, 1);
});

test('duplicate requests coalesce, expired entries reload, rejected loads clear', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const cache = new TtlCache<number>(20);
  let calls = 0;
  const load = () => cache.getOrLoad('same', async () => ++calls);
  assert.deepEqual(await Promise.all([load(), load(), load()]), [1, 1, 1]);
  t.mock.timers.tick(20);
  assert.equal(await load(), 2);
  await assert.rejects(cache.getOrLoad('failure', async () => { throw Error('failed'); }));
  assert.equal(await cache.getOrLoad('failure', async () => 3), 3);
});

test('attempt limits, Retry-After, timeouts, no paid retries or raw diagnostics', async () => {
  const fetch = globalThis.fetch;
  const limits = new Limits();
  let calls = 0;
  try {
    globalThis.fetch = async () => { calls++; return new Response('', { status: 503 }); };
    await assert.rejects(new Budget(limits).run(basic, () => request('https://example.com')), /503/);
    assert.equal(calls, 2);
    await assert.rejects(new Budget(limits).run({ ...basic, metered: true }, () => request('https://example.com')));
    assert.equal(calls, 3);
    globalThis.fetch = async () => {
      calls++; return new Response('private', { status: 429, headers: { 'Retry-After': '60' } });
    };
    await assert.rejects(new Budget(limits).run(basic, () => request('https://example.com')), /429/);
    await assert.rejects(new Budget(limits).run(basic, () => request('https://example.com')), /cooling/);
    assert.equal(calls, 4);
    await assert.rejects(new Budget(new Limits(), false, 10).run(basic, () => new Promise(() => {})), /deadline/);
    const healthy = { ...basic, id: 'healthy', check: async () => [result(name, 'available', 'registry', 'verified')] };
    const broken = { ...basic, check: async () => { throw new Error('PRIVATE_QUERY SECRET_KEY'); } };
    const manager = new ProviderManager(registry([healthy, broken]));
    const initial = process.env.DOMAIN_PROVIDERS;
    try {
      process.env.DOMAIN_PROVIDERS = 'healthy,sample';
      const value: any = await executeTool('compare_domain_prices', { domain: name }, manager);
      assert.equal(value.comparison.consensusAvailable, true);
      assert.equal(value.coverage.partial, true);
      assert.doesNotMatch(JSON.stringify(value), /PRIVATE_QUERY|SECRET_KEY/);
    } finally {
      if (initial === undefined) delete process.env.DOMAIN_PROVIDERS;
      else process.env.DOMAIN_PROVIDERS = initial;
    }
  } finally { globalThis.fetch = fetch; }
});

test('manual approval uses only its bound registrar, amount, currency, term and freshness', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let rate = '14.00';
  let renew = '15.00';
  let term = 1;
  let writes = 0;
  await withProvider('porkbun', async req => {
    if (req.url.includes('vercel.com')) return Response.json({
      results: [{ domain: name, price: 1, years: 1, available: true, premium: false }],
    });
    if (!req.url.endsWith('/domain/checkDomain')) { writes++; throw new Error('Unexpected operation'); }
    return Response.json({ status: 'SUCCESS', domains: { [name]: { avail: 'yes', premium: 'no',
      price: rate, minDuration: term, firstYearPromo: 'no', additional: { renewal: { price: renew } } } } });
  }, async call => {
    const plan = async () => (await call('plan_domain_purchase', { domain: 'Sample.COM.' })).plan;
    const register = (guardPhrase: string, changes: object = {}) =>
      call('register_domain', { domain: name, registrar: 'porkbun', guardPhrase, ...changes });
    const approval = await plan();
    assert.equal(approval.cheapestQuote.registrar, 'vercel');
    assert.equal(approval.purchaseQuote.registrar, 'porkbun');
    assert.match(approval.guardPhrase, /^BUY sample\.com VIA PORKBUN FOR 14\.00 USD TERM 1Y /);
    await assert.rejects(register(approval.guardPhrase, { registrar: 'cloudflare' }));
    await assert.rejects(register(approval.guardPhrase, { registrar: 'vercel' }));
    await assert.rejects(register(approval.guardPhrase, { domain: 'another.com' }));
    await assert.rejects(register(approval.guardPhrase.replace('USD', 'EUR')));
    rate = '15.00';
    await assert.rejects(register(approval.guardPhrase), /changed/);
    const prior = await plan();
    rate = '7.50'; term = 2;
    await assert.rejects(register(prior.guardPhrase), /changed/);
    term = 1;
    const renewal = await plan();
    renew = '25.00';
    await assert.rejects(register(renewal.guardPhrase), /changed/);
    const expired = await plan();
    t.mock.timers.tick(60_000);
    await assert.rejects(register(expired.guardPhrase), /expired/);
    const fresh = await plan();
    const preview = await register(fresh.guardPhrase);
    assert.equal(preview.liveAttempted, false);
    await assert.rejects(register(fresh.guardPhrase));
    process.env.DOMAIN_PURCHASE_MODE = 'disabled';
    assert.equal((await plan()).guardPhrase, null);
    assert.equal(writes, 0);
  }, { DOMAIN_PURCHASE_MODE: 'manual', DOMAIN_PROVIDERS: 'vercel,porkbun' });
});

test('numeric ideas survive IDNA, explicit-only providers cannot price generated names', async () => {
  const original = process.env;
  process.env = { DOMAIN_PROVIDERS: 'sample' };
  let calls = 0;
  const manager = new ProviderManager(registry([{
    ...basic, explicitOnly: true, batchSize: 1, bulk: false,
    async check() { calls++; return []; },
    async estimate() { calls++; return null; },
  }]));
  try {
    const data: any = await executeTool('discover_domain_options',
      { query: '123', tlds: ['co.uk'], maxBaseNames: 1 }, manager);
    assert.deepEqual(data.baseNames, ['123']);
    assert.equal(data.results[0].domain, '123.co.uk');
    assert.equal(data.coverage.partial, true);
    assert.equal(calls, 0);
  } finally { process.env = original; }
});

test('premium names and ambiguous terms cannot inherit an unrelated standard estimate', async () => {
  const original = process.env;
  process.env = { DOMAIN_PROVIDERS: 'real,standard,catalog' };
  const manager = new ProviderManager(registry([
    { ...basic, id: 'real', quotes: true, check: async domains => domains.map(d =>
      result(d, d === name ? 'premium' : 'available', 'registry', 'checked')) },
    { ...basic, id: 'standard', quotes: true, check: async domains => domains.map(d =>
      result(d, 'available', 'registry', 'checked', {
        currency: 'USD', registrationCost: 12, minimumRegistrationYears: 1, premium: false,
      })) },
    { ...basic, id: 'catalog', estimate: async () => ({ currency: 'USD', registrationCost: 1 }) },
  ]));
  try {
    const { ranking }: any = await executeTool('assess_domain_candidates',
      { query: 'sample', domains: [name, 'example.com'] }, manager);
    for (const row of ranking) {
      assert.equal(row.conflict, true);
      assert.equal(row.availability, null);
      assert.equal(row.cheapestQuote, null);
      assert.equal(row.estimatedRegistrationCost, undefined);
    }
    const { ranking: [premium] }: any = await executeTool('assess_domain_candidates',
      { query: 'sample', domains: [name], providers: ['real', 'catalog'] }, manager);
    assert.equal(premium.status, 'premium');
    assert.equal(premium.estimatedRegistrationCost, undefined);
    assert.equal(premium.quotes[0].exact, false);
    const signals = ['registered', 'reserved'].map(status =>
      matchChecks(basic, [name], [result(name, status as 'reserved' | 'registered', 'registry', 'checked')], now())[0].signal);
    assert.deepEqual(consensus(signals), { conflict: true, status: 'unknown', consensusAvailable: null });
  } finally { process.env = original; }
});

test('a private marketplace keyword stays local and an explicit domain remains usable', async () => {
  const original = process.env;
  process.env = { DOMAIN_PROVIDERS: 'sample' };
  const queries: string[] = [];
  const manager = new ProviderManager(registry([{
    ...basic, async resale(query) { queries.push(query); return []; },
  }]));
  try {
    const withheld: any = await executeTool('search_domain_listings', { query: 'private idea' }, manager);
    assert.equal(withheld.coverage.issues[0].reason, 'Keyword sharing disabled');
    await executeTool('search_domain_listings', { query: name }, manager);
    assert.deepEqual(queries, [name]);
  } finally { process.env = original; }
});

test('Porkbun conflicting fields fail closed and public estimates remain separate from key setup', async () => {
  await withProvider('porkbun', req => {
    if (req.url.includes('/pricing/')) return Response.json({ status: 'SUCCESS', pricing: {} });
    return Response.json({ status: 'SUCCESS', domains: {
      'first.com': { avail: 'yes', inYourAccount: true },
      'second.com': { avail: 'yes', note: 'domain is reserved' },
    } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: ['first.com', 'second.com'] });
    assert.ok(ranking.every((r: any) => r.status === 'failed' && r.availability === null && !r.cheapestQuote));
    delete process.env.PORKBUN_API_KEY;
    const { providerStatuses } = await call('list_domain_providers');
    const row = providerStatuses.find((p: any) => p.id === 'porkbun');
    assert.deepEqual(row.usable, ['estimate']);
    assert.deepEqual(row.missingByOperation.check, ['PORKBUN_API_KEY']);
    assert.equal(row.missingByOperation.estimate, undefined);
  });
});

test('credentials rejected on a check cannot trigger a second authenticated estimate', async () => {
  let calls = 0;
  await withProvider('whc', () => {
    calls++;
    return Response.json({ message: 'private authentication details' }, { status: 403 });
  }, async call => {
    const { comparison, coverage } = await call('compare_domain_prices', { domain: name });
    assert.equal(comparison.status, 'failed');
    assert.equal(coverage.issues[0].httpStatus, 403);
    assert.doesNotMatch(JSON.stringify(coverage), /private/);
  }, { WHC_CLIENT_ID: '42' });
  assert.equal(calls, 1);
});
