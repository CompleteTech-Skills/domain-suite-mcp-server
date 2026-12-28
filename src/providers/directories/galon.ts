import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, result } from '../base.js';

const base = 'https://api.galon.ai/v1/';
const price = z.object({ amount_minor: z.number().int().nonnegative().safe(), currency: z.literal('USD') });
const outcome = z.object({
  domain: z.string().optional(), available: z.boolean().nullish(), sale_price: price.nullish(),
  expires_at: z.string().datetime({ offset: true }).optional(),
});
const job = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,128}$/i),
  project_id: z.string().uuid(), type: z.string(), status: z.string(), final: z.boolean(),
  completed_at: z.string().datetime({ offset: true }).nullish(), result: z.unknown(),
});

async function runJob(type: 'domain.lookup' | 'domain.quote', domain: string, project: string, auth: Record<string, string>) {
  const input = type === 'domain.lookup' ? { domain } : { domain, operation: 'create', period: 1 };
  const submitted = await json(base + 'jobs', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ type, input }),
  });
  const response = z.object({ job });
  let current = response.parse(submitted).job;
  const id = current.id;
  for (let poll = 0; poll <= 3; poll++) {
    if (current.project_id !== project || current.type !== type || current.id !== id) {
      throw new ProviderError('Galon job mismatch');
    }
    if (current.final) {
      if (current.status !== 'succeeded' || !current.completed_at) throw new ProviderError('Galon job failed');
      const data = outcome.parse(current.result);
      if (data.domain && normalizeDomain(data.domain) !== domain) throw new ProviderError('Galon name mismatch');
      return { data, checkedAt: current.completed_at };
    }
    if (poll === 3) break;
    if (poll) await wait(poll * 250);
    current = response.parse(await json(base + 'jobs/' + id, { headers: { ...auth } })).job;
  }
  throw new ProviderError('Galon job still pending');
}

export const galon = defineProvider({
  id: 'galon', name: 'Galon Domains', upstream: 'galon', credentials: ['GALON_API_KEY'],
  batchSize: 1, quotes: true, estimates: true, concurrency: 1, maxRequests: 9,
  rateLimits: [{ units: 'requests', limit: 120, windowMs: 60_000 }],
  notes: ['Uses only read-only lookup and price jobs. Project must authorize lookup. Test keys do not confirm availability.'],
  async check([domain]) {
    const headers = { Authorization: 'Bearer ' + process.env.GALON_API_KEY };
    const catalog = z.object({
      environment: z.enum(['test', 'live']), project_id: z.string().uuid(),
      tools: z.array(z.object({ id: z.string() })),
    }).parse(await json(base + 'tools', { headers }));
    const enabled = (id: string) => catalog.tools.some(tool => tool.id === id);
    if (!enabled('domain.lookup')) throw new ProviderError('Project does not permit Galon domain lookup');
    const { data, checkedAt } = await runJob('domain.lookup', domain, catalog.project_id, headers);
    if (catalog.environment !== 'live') return [{
      ...result(domain, 'unknown', 'registrar', 'Galon test project'), checkedAt,
    }];
    const valid = data.available === true;
    const observation = result(domain, valid ? 'available' : data.available === false ? 'unavailable' : 'unknown',
      'registry', 'Galon registry lookup',
      valid && data.sale_price ? {
        exact: false, currency: 'USD', reportedAmount: data.sale_price.amount_minor / 100,
        note: 'Lookup price before a separate quote.',
      } : undefined);
    if (valid && enabled('domain.quote')) {
      try {
        const { data: offer } = await runJob('domain.quote', domain, catalog.project_id, headers);
        if (!offer.sale_price || offer.expires_at && Date.parse(offer.expires_at) <= Date.now()) {
          throw new ProviderError('Missing or expired Galon price');
        }
        observation.quote = {
          exact: true, currency: 'USD', minimumRegistrationYears: 1,
          registrationCost: offer.sale_price.amount_minor / 100,
        };
      } catch { reportPartial('Galon quote unavailable'); }
    }
    return [{ ...observation, checkedAt }];
  },
});
