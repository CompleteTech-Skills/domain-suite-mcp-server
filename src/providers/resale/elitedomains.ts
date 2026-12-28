import { ProviderError, readText, request } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

// The published OpenAPI document names the .com API as canonical and the older .de host as an alias.
async function get(path: 'domains/check' | 'domains/prices' | 'backorder/droplist', params: Record<string, string>) {
  const response = await request('https://api.elitedomains.com/' + path + '?' + new URLSearchParams(params), {
    headers: { Authorization: 'Bearer ' + process.env.ELITEDOMAINS_TOKEN!, Accept: 'application/json' },
  });
  if (response.headers.get('X-Simulation') === '1') {
    await response.body?.cancel();
    throw new ProviderError('Simulation response discarded');
  }
  const data = JSON.parse(await readText(response));
  if (data?.simulated === true) throw new ProviderError('Simulation response discarded');
  return data;
}

export const elitedomains = defineProvider({
  id: 'elitedomains', name: 'ELITEDOMAINS', upstream: 'elitedomains',
  credentials: ['ELITEDOMAINS_TOKEN'], batchSize: 1, quotes: true,
  rateLimits: [
    { units: 'requests', limit: 10, windowMs: 60_000 },
    { units: 'requests', limit: 100, windowMs: 86_400_000 },
  ],
  notes: ['Grant domains:read and catcher:read only. Locally capped at droptime limits. Exact gross EUR and estimated net EUR.'],
  async check([domain]) {
    const data = await get('domains/check', { name: domain });
    if (typeof data?.name !== 'string' || typeof data.message !== 'string' ||
      (data.status !== undefined && data.status !== data.message)) throw new Error('Invalid status');
    if (data.message === 'connect') return [result(data.name, 'registered', 'registry', 'Registry reports connect')];
    if (['redemptionPeriod', 'transfer_lock', 'transit'].includes(data.message)) {
      return [result(data.name, 'restricted', 'registry', 'Registry returned a restricted domain status')];
    }
    if (data.message !== 'free') return [result(data.name, 'unknown', 'registry', 'Unrecognized registry status')];
    if (data.action === null) return [result(data.name, 'restricted', 'registry', 'No registration action available')];
    if (data.action !== undefined && data.action !== 'register') throw new Error('Conflicting order preview');
    const periods = (Array.isArray(data.periods) ? data.periods : [])
      .filter((p: any) => Number.isInteger(p?.months) && p.months > 0)
      .sort((a: any, b: any) => a.months - b.months);
    const months = periods[0]?.months ?? data.default_period;
    const amount = money(periods[0]?.price_gross ?? (months === data.default_period ? data.price_gross : undefined));
    const years = Number.isInteger(months) && months > 0 && months % 12 === 0 ? months / 12 : undefined;
    const renewal = money(data.renew?.price_gross);
    return [result(data.name, 'available', 'registry', 'ELITEDOMAINS registry status free', amount === undefined ? undefined : {
      currency: 'EUR', minimumRegistrationYears: years, totalInitialCost: amount, feesIncluded: true,
      registrationCost: years === 1 ? amount : undefined,
      renewalCost: data.renew?.interval === 'yearly' ? renewal : undefined,
      renewalTermCost: renewal, note: months === 1 ? 'Gross charge through end of current month, monthly renewal.' : 'Gross registration including VAT.',
    })];
  },
  async estimate(tld) {
    const data = await get('domains/prices', { tld });
    const item = data.data.find((row: any) => row?.tld === tld && row.registrable === true);
    const amount = money(item?.price?.reg);
    if (amount === undefined) return null;
    const interval = item.interval?.reg;
    return {
      currency: 'EUR', feesIncluded: false, reportedAmount: amount,
      registrationCost: interval === 'yearly' || (interval === 'one_time' && item.runtime === 12) ? amount : undefined,
      renewalCost: item.interval?.renew === 'yearly' ? money(item.price.renew) : undefined,
      transferCost: money(item.price.transfer), promotion: item.promotion?.reg ? 'Account promotion' : undefined,
      note: interval === 'monthly' ? 'Monthly tariff, excluding VAT.' : 'Account tariff, excluding VAT.',
    };
  },
  async resale(query, tlds, limit) {
    const extensions = tlds.length ? tlds.filter(tld => ['de', 'ch', 'li', 'at'].includes(tld)) : ['de', 'ch', 'li', 'at'];
    if (!extensions.length) return [];
    const data = await get('backorder/droplist', { search: query, tld: extensions.join(','), per_page: String(limit) });
    return data.data.flatMap((item: any) => typeof item?.name === 'string' && ['rgp', 'quarantine', 'drop'].includes(item.type)
      ? [{ domain: item.name, kind: 'estimated drop (' + item.type + ')' }] : []);
  },
});
