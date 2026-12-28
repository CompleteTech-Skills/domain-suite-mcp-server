// Synthetic shape from https://vercel.com/docs/domains/registrar-api.
// Preloaded only by the Python integration test. No request may leave Node.
import assert from 'node:assert/strict';

globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://api.vercel.com/v1/registrar/domains/search');
  assert.equal(init.method, 'POST');
  assert.equal(new Headers(init.headers).has('authorization'), false);
  assert.deepEqual(JSON.parse(init.body), { domains: ['sample.com', 'sample.ai', 'omitted.com'] });
  return Response.json({
    results: [
      { domain: 'sample.ai', premium: true, available: true, years: 2, price: 160, renewalPrice: 170 },
      { domain: 'sample.com', premium: false, available: true, years: 1, price: 10, renewalPrice: 12 }
    ]
  });
};
