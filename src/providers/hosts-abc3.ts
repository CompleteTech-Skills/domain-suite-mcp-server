import { z } from 'zod';
import { json } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';

const searchResult = z.object({
  domain: z.string(),
  status: z.union([z.literal('available'), z.literal('not_available'), z.literal(false)]),
  price: z.unknown(),
});

// Cosmotown Reseller API V1.2, Search Domains. The published example
// includes three names. The API does not specify a maximum or price term.
const cosmotown = defineProvider({
  id: 'cosmotown', name: 'Cosmotown', upstream: 'cosmotown',
  credentials: ['COSMOTOWN_API_KEY'], batchSize: 3, concurrency: 1,
  metered: true, quotes: true,
  notes: ['Invited resellers with an allowlisted IP. Verify access in the vendor sandbox before enabling.'],
  async check(domains) {
    const data = await json('https://cosmotown.com/v1/reseller/searchdomains', {
      method: 'POST',
      headers: {
        'X-API-TOKEN': process.env.COSMOTOWN_API_KEY!,
        'Content-Type': 'application/json', Accept: 'application/json',
      },
      body: JSON.stringify({ domains }),
    });
    if (!Array.isArray(data?.domains)) throw new Error('Invalid Cosmotown search response');
    return (data.domains as unknown[]).flatMap(row => {
      const parsed = searchResult.safeParse(row);
      if (!parsed.success) return [];
      const { domain, status, price } = parsed.data;
      if (status === false) return [result(domain, 'failed', 'registrar', 'Cosmotown rejected the name')];
      if (status === 'not_available') {
        return [result(domain, 'unavailable', 'registrar', 'Unavailable at Cosmotown')];
      }
      const amount = money(price);
      return [result(domain, 'available', 'registrar', 'Registrar indication only. Registry confirmation required.',
        amount === undefined ? undefined : {
          currency: 'UNKNOWN', unit: 'unknown', reportedAmount: amount,
          note: 'Search price. Currency, unit and registration term unspecified.',
        })];
    });
  },
});

export const providers: SearchProvider[] = [cosmotown];
