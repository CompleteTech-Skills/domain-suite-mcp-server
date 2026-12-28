import { z } from 'zod';
import { defineProvider, money, result } from '../base.js';
import { callMcp } from '../mcp/client.js';

const pin = { id: 'domhaul', url: 'https://www.domhaul.com/api/mcp/mcp' };
const domainRow = z.object({
  domain: z.string(), available: z.boolean().nullable(),
  registrar: z.string().optional(), sold_here: z.boolean().optional(),
  price_usd: z.number().nonnegative().nullish(),
  term_years: z.number().int().positive().optional(),
  price_source: z.enum(['checkout', 'estimate']).optional(),
});

export const domhaul = defineProvider({
  id: pin.id, name: 'domhaul', upstream: 'rdap', credentials: [],
  batchSize: 50, quotes: true, bulk: false, explicitOnly: true,
  notes: ['Explicit shortlists only. The terms prohibit automated bulk querying.'],
  async check(domains) {
    return callMcp({ ...pin, tool: 'check_domains' }, { domains }, data => {
      const rows = z.object({ results: z.array(z.unknown()).max(50) }).parse(data);
      return rows.results.flatMap(item => {
        const parsed = domainRow.safeParse(item);
        if (!parsed.success) return [];
        const row = parsed.data;
        if (row.available === null) return [result(row.domain, 'failed', 'rdap', 'RDAP did not answer')];
        if (!row.available) return [result(row.domain, row.registrar ? 'registered' : 'unavailable',
          'rdap', 'domhaul reported an unavailable name from RDAP')];
        if (row.sold_here === false) return [result(row.domain, 'unsupported', 'rdap',
          'Extension is outside the domhaul checkout catalog')];
        const amount = money(row.price_usd);
        const checkout = row.price_source === 'checkout';
        return [result(row.domain, 'unknown', 'rdap', 'No RDAP registration found. Availability remains unconfirmed.',
          amount === undefined ? undefined : {
            seller: checkout ? 'domhaul' : 'Namecheap', exact: checkout, currency: 'USD',
            minimumRegistrationYears: row.term_years, totalInitialCost: amount,
            registrationCost: row.term_years === 1 ? amount : undefined,
            note: checkout ? 'Dynadot registration through domhaul. Confirm the total at checkout.'
              : 'Registrar retail estimate.',
          })];
      });
    });
  },
  async estimate(tld) {
    return callMcp({ ...pin, tool: 'get_tld_prices' }, { tlds: [tld] }, data => {
      const rows = z.object({ prices: z.array(z.object({
        tld: z.string(), first_year_usd: z.number().nonnegative().nullable(),
      })).max(20) }).parse(data);
      const matches = rows.prices.filter(row => row.tld.toLowerCase() === '.' + tld);
      const amount = matches.length === 1 ? money(matches[0].first_year_usd) : undefined;
      return amount === undefined ? null : { currency: 'USD', seller: 'Namecheap', registrationCost: amount };
    });
  },
});
