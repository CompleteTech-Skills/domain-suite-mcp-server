import { z } from 'zod';
import { defineProvider, money, result } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { named, registrar } from './common.js';

const ionosPin = {
  id: 'ionos', tool: 'domains_check_domain_availability', url: 'https://mcp.ionos.com/mcp', tokenEnv: 'IONOS_PAT',
};

export const ionos = defineProvider({
  id: 'ionos', name: 'IONOS Hosting MCP', upstream: 'ionos', credentials: ['IONOS_PAT'],
  batchSize: 10, explicitOnly: true, bulk: false,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 60_000 }],
  notes: ['Use only for domains the user literally supplied. Unsupported TLDs are reported as unavailable.'],
  async check(domains) {
    return callMcp(ionosPin, { domains }, data => {
      const rows = z.object({ domains: z.array(z.unknown()) }).parse(data);
      return rows.domains.flatMap(item => {
        const row = named.extend({ available: z.boolean() }).safeParse(item);
        if (!row.success) return [];
        return [row.data.available ? registrar(row.data.domain, true) :
          result(row.data.domain, 'unknown', 'registrar', 'Unavailable or unsupported at IONOS.')];
      });
    });
  },
});

const entriPin = { id: 'entri', url: 'https://mcp.entri.com/mcp', tokenEnv: 'ENTRI_MCP_TOKEN' };
function dollars(value?: string) {
  return money(value?.match(/^\$(\d+(?:\.\d{1,2})?)\/year$/)?.[1]);
}

export const entri = defineProvider({
  id: 'entri', name: 'Entri MCP', upstream: 'Entri partner (IONOS, Squarespace or GoDaddy)',
  credentials: ['ENTRI_MCP_TOKEN'], quotes: true, batchSize: 1, maxRequests: 36,
  notes: ['AI suggestions. Partner may overlap direct sources. A dollar symbol alone does not identify currency.'],
  async check([domain]) {
    return callMcp({ ...entriPin, tool: 'search-domain-availability' }, { domain }, data => {
      const row = named.extend({ available: z.boolean(), price: z.string().optional(),
        renewalPrice: z.string().optional() }).parse(data);
      const check = registrar(row.domain, row.available);
      const cost = dollars(row.price);
      if (row.available && cost !== undefined) {
        check.quote = { registrationCost: cost, renewalCost: dollars(row.renewalPrice), currency: 'UNKNOWN',
          note: 'Annual dollar amount. Currency and minimum term unspecified.' };
      }
      return [check];
    });
  },
  async suggest(query, _tlds, limit) {
    return callMcp({ ...entriPin, tool: 'generate-domain-suggestions' },
      { keywords: query, limit: Math.max(5, limit) }, data => {
        const rows = z.object({ suggestions: z.array(named) }).parse(data);
        return rows.suggestions.map(row => row.domain.replace(/^🏆\s+/, ''));
      });
  },
});
