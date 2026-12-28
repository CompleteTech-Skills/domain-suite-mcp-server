import { json } from '../../http.js';
import { defineProvider, money, result } from '../base.js';
import { post, termPrice, years } from './common.js';

function endpoint(method: string) {
  const args = new URLSearchParams({ apiKey: process.env.NETISTRAR_API_KEY!, apiSecret: process.env.NETISTRAR_API_SECRET! });
  return 'https://restapi.netistrar.com/domains/' + method + '?' + args;
}

interface BuyPrice {
  numberOfYears: number;
  confirmedBuyPrice?: unknown;
  priceType: string;
}

export const netistrar = defineProvider({
  id: 'netistrar', name: 'Netistrar', upstream: 'netistrar',
  credentials: ['NETISTRAR_API_KEY', 'NETISTRAR_API_SECRET'], batchSize: 1, quotes: true,
  notes: ['Keep URLs out of logs. Zone hints are suggestions only. Pricing uses the account currency.'],
  async check([domain]) {
    const row = await json(endpoint('available/' + encodeURIComponent(domain)));
    if (typeof row?.domainName !== 'string') return [];
    const name = row.domainName;
    switch (row.availability) {
      case 'MY_DOMAIN': return [result(name, 'registered', 'registry', 'Already held')];
      case 'UNAVAILABLE': return [result(name, 'unavailable', 'registry', 'Unavailable at registry')];
      case 'AVAILABLE': {
        const prices: BuyPrice[] = row.prices?.registration ?? [];
        const first = prices.filter(entry => years(entry?.numberOfYears))
          .sort((a, b) => a.numberOfYears - b.numberOfYears)[0];
        const premium = row.pricingType === 'PREMIUM' || first?.priceType === 'PREMIUM';
        // The PHP client's contract has no currency field. Do not assume GBP.
        const quote = termPrice(first?.confirmedBuyPrice, undefined, first?.numberOfYears, premium);
        if (quote) {
          const renewal: BuyPrice[] = row.prices?.renewal ?? [];
          quote.renewalCost = money(renewal.find(r => r?.numberOfYears === 1)?.confirmedBuyPrice);
          quote.note = 'Amounts in unspecified account currency';
        }
        return [result(name, premium ? 'premium' : 'available', 'registry', 'Live registry check', quote)];
      }
      default: return [result(name, 'unknown', 'indexed', 'Live answer unavailable')];
    }
  },
  async suggest(query, tlds) {
    const data = await json(endpoint('hinted'), post({
      searchString: query.replace(/\s+/g, ''), tlds, suggestions: true,
    }));
    if (!data || typeof data !== 'object' || (!data.tldResults && !data.suggestions && !data.tldSuggestions)) {
      throw new Error('Invalid Netistrar hint response');
    }
    const entries = [
      ...Object.values(data.tldResults ?? {}), ...Object.values(data.suggestions ?? {}),
      ...Object.values(data.tldSuggestions ?? {}).flat(),
    ];
    return entries.flatMap(entry => (
      entry && typeof entry === 'object' && 'domainName' in entry && typeof entry.domainName === 'string'
        ? [entry.domainName] : []
    ));
  },
});
