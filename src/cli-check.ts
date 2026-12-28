/** Single native read operation for the Python checkpoint dispatcher.
 * Never accept a URL, arbitrary method, executable or credentials in the envelope.
 */
import { z } from 'zod';
import { normalizeDomain } from './domain-utils.js';
import { matchChecks } from './evidence.js';
import { Budget, Limits, ProviderError } from './http.js';
import { bulkProviders, providers } from './registry.js';

const input = z.object({
  provider: z.string(),
  domains: z.array(z.string().max(1024)).min(1).max(5000),
  allowMetered: z.boolean().optional(),
}).strict();

async function executeBatch() {
  let payload = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    payload += chunk;
    if (payload.length > 2_000_000) throw new Error();
  }
  const batch = input.parse(JSON.parse(payload));
  const spec = bulkProviders().find(item => item.id === batch.provider);
  const adapter = providers.get(batch.provider);
  if (!spec || !adapter?.check || (spec.metered && !batch.allowMetered) ||
      spec.credentials.some(key => !process.env[key]?.trim()) || batch.domains.length > spec.batchSize) {
    throw new Error();
  }
  const domains = [...new Set(batch.domains.map(normalizeDomain))];
  // Python owns retries, durable windows and per-provider pacing.
  const budget = new Budget(new Limits(), false);
  const rows = await budget.run(adapter, () => adapter.check!(domains), domains.length);
  return { results: matchChecks(adapter, domains, rows, new Date().toISOString()) };
}

const reply = await executeBatch().catch(error => error instanceof ProviderError
  ? { error: 'Provider request failed', httpStatus: error.httpStatus, retryAfter: error.retryAfter,
      retryable: error.retryable }
  : { error: 'Invalid request or provider response' });
process.stdout.write(JSON.stringify(reply));
