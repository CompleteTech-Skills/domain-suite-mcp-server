// Synthetic output matching nameslink 1.1.19 src/domain.mjs. No network.
import assert from 'node:assert/strict';
const [group, action, json, ...args] = process.argv.slice(2);
assert.equal(group, 'domain');
assert.equal(json, '--json');
assert.equal(process.env.NAMESLINK_CONFIG_DIR, process.cwd());
assert.equal(process.env.NAMESLINK_TELEMETRY_DISABLED, '1');
assert.equal(process.env.NAMESLINK_NO_SKILL_NOTIFIER, '1');
assert.equal(process.env.DOMAIN_PROVIDERS, undefined);
assert.equal(process.env.NAMESLINK_SECRET_KEY, undefined);
assert.equal(process.env.NAMESLINK_ENDPOINT, 'https://www.nameslink.com/api');
const header = { apiVersion: 'domain-discovery.nameslink.com/v1', priceBinding: 'INDICATIVE' };
if (action === 'check') {
  assert.equal(args[0], '--');
  const results = args.slice(1).reverse().map(domainName => ({
    domainName, status: 'AVAILABLE', available: 1, premium: false,
    registerPrice: 42, registerCurrency: 'CNY', renewPrice: 55, renewCurrency: 'CNY',
  }));
  console.log(JSON.stringify({ ...header, mode: 'CHECK', results }));
} else {
  assert.equal(action, 'search');
  assert.equal(args[0], '--limit');
  assert.equal(args[2], '--');
  assert.equal(args.length, 4);
  console.log(JSON.stringify({ ...header, mode: 'SEARCH', candidates: [
    { domainName: 'sample.com', status: 'AVAILABLE', available: 1 },
    { domainName: 'resale.com', status: 'ON_SALE', available: null, displayPrice: 1234 },
  ] }));
}
