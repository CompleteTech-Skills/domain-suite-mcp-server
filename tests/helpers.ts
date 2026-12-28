import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { ProviderManager } from '../src/provider-manager.js';
import { providers } from '../src/registry.js';
import { executeTool } from '../src/tools.js';

type Call = (name: string, args?: Record<string, unknown>) => Promise<any>;

/** No inherited provider credentials. Synthetic configuration for this test only. */
export async function withProvider(
  id: string, reply: (request: Request) => Response | Promise<Response>,
  exercise: (call: Call) => Promise<void>, overrides: Record<string, string | undefined> = {},
): Promise<void> {
  const original = process.env;
  const fetch = globalThis.fetch;
  const provider = providers.get(id);
  if (!provider) throw new Error('Unregistered test provider: ' + id);
  const service = new ProviderManager();
  process.env = {
    ...Object.fromEntries(provider.credentials.map(key => [key, 'fixture'])),
    DOMAIN_PROVIDERS: id, DOMAIN_METERED_PROVIDERS: id, DOMAIN_SHARE_BRIEF: 'true',
    ...overrides,
  };
  globalThis.fetch = async (input, init) => reply(new Request(input, init));
  try {
    await exercise(async (name, args = {}) => {
      const selectable = !['list_domain_providers', 'plan_domain_purchase', 'register_domain'].includes(name);
      const value = await executeTool(name, {
        ...(selectable ? { providers: [id] } : {}), ...args,
      }, service);
      if (original.DOMAIN_TEST_REPORT) record(original.DOMAIN_TEST_REPORT, id, value);
      return value;
    });
  } finally {
    globalThis.fetch = fetch;
    process.env = original;
  }
}

// Require attributed normalized output through a public tool. Calling an
// adapter directly, or merely listing its metadata, cannot cover a capability.
function record(folder: string, id: string, value: any) {
  const rows = value.ranking ?? value.results ?? (value.comparison ? [value.comparison] : []);
  const covered = new Set<string>();
  let checked = 0;
  for (const row of rows) {
    if (row.suggestedBy?.includes(id)) covered.add('suggest');
    for (const signal of row.availabilitySignals ?? []) {
      if (signal.source === id && signal.upstream && signal.status && signal.status !== 'failed') {
        covered.add('check');
        checked++;
      }
    }
    for (const quote of row.quotes ?? []) {
      if (quote.registrar === id && quote.currency && [quote.registrationCost, quote.totalInitialCost,
        quote.reportedAmount, quote.renewalCost, quote.transferCost].some(Number.isFinite)) {
        covered.add(quote.exact ? 'quote' : 'estimate');
      }
    }
  }
  if (checked > 1) covered.add('batch');
  if (value.listings?.some((r: any) => r.provider === id && r.domain)) covered.add('resale');
  if (covered.size) appendFileSync(join(folder, String(process.pid)), [...covered].map(op => id + '/' + op + '\n').join(''));
}
