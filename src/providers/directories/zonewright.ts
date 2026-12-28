import { z } from 'zod';
import { json } from '../../http.js';
import { defineProvider, result } from '../base.js';

// The OpenAPI contract describes the verdict fields but omits a result
// envelope. Accept only structured domain records with the documented flags.
async function submit(operation: 'check_domains' | 'search_names', input: object) {
  const data = await json('https://zonewright.dev/v1/' + operation, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const entries = z.array(z.unknown()).max(25);
  return Array.isArray(data) ? entries.parse(data) : z.object({ results: entries }).parse(data).results;
}

const row = z.object({
  domain: z.string(), availability: z.enum(['available', 'taken', 'premium', 'unknown']),
  can_register: z.boolean().optional(),
});

export const zonewright = defineProvider({
  id: 'zonewright', name: 'Zonewright', upstream: 'zonewright',
  credentials: [], batchSize: 25,
  notes: ['Price field names not documented. Premium domains are not offered.'],
  async check(domains) {
    const items = await submit('check_domains', { domains });
    return items.flatMap(item => {
      const parsed = row.safeParse(item);
      if (!parsed.success) return [];
      const { domain, availability, can_register } = parsed.data;
      if ((availability === 'available') !== (can_register === true)) return [];
      if (availability === 'premium') return [result(domain, 'restricted', 'registry',
        'Zonewright reports a premium name outside its catalog')];
      return [result(domain, availability === 'taken' ? 'unavailable' : availability, 'registry',
        'Zonewright live registrar check returned ' + availability)];
    });
  },
  async suggest(query, tlds, limit) {
    const items = await submit('search_names', { keywords: query, tlds, limit: Math.min(limit, 25) });
    return items.flatMap(item => {
      const parsed = z.object({ domain: z.string() }).safeParse(item);
      return parsed.success ? [parsed.data.domain] : [];
    });
  },
});
