import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

// Authentication, common envelope and list types are documented in the API's
// "Accessing the API", "User authentication" and "Parameters and return values" guides.
type Operation = 'listing/list' | 'buyer/expiring/domain/list' | 'domain/check' | 'domain/pricelist';

async function queryApi(operation: Operation, params: Record<string, string> = {}) {
  const basic = Buffer.from(process.env.AFTERMARKET_PL_KEY! + ':' + process.env.AFTERMARKET_PL_SECRET!).toString('base64');
  const payload = await json('https://json.aftermarket.pl/' + operation, {
    method: 'POST', body: new URLSearchParams(params), headers: { Authorization: 'Basic ' + basic },
  });
  if (payload?.ok !== 1 || !Array.isArray(payload.data)) throw new Error('Aftermarket.pl request failed');
  return payload.data.filter((row: unknown) => row && typeof row === 'object') as Record<string, unknown>[];
}

function currency(value: unknown) {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : 'UNKNOWN';
}

function endsAt(value: unknown) {
  if (typeof value === 'number' && value > 0 && value < 1e11) return new Date(value * 1000).toISOString();
}

export const aftermarketPl = defineProvider({
  id: 'aftermarket-pl', name: 'Aftermarket.pl', upstream: 'aftermarket-pl',
  credentials: ['AFTERMARKET_PL_KEY', 'AFTERMARKET_PL_SECRET'], batchSize: 20, quotes: true,
  notes: ['Registration checks use the minimum term. Registry freshness is unspecified. Local cap 20 names.'],
  async check(domains) {
    const data = await queryApi('domain/check', { names: domains.join(',') });
    return data.flatMap((row): CheckResult[] => {
      if (typeof row.name !== 'string') return [];
      if (row.available === false || row.available === 0) {
        return [result(row.name, 'unavailable', 'registrar', 'Registration unavailable at Aftermarket.pl')];
      }
      if (row.available !== true && row.available !== 1) {
        return [result(row.name, 'failed', 'registrar', 'Missing registration status')];
      }
      // Omitting period requests the registry minimum. Do not infer it from a free-form periods string.
      const term = typeof row.registrationPeriods === 'string' && /^[1-9]\d?$/.test(row.registrationPeriods)
        ? Number(row.registrationPeriods) : undefined;
      const amount = money(row.amount);
      return [result(row.name, 'available', 'registrar', 'Affirmative registrar check without a registry freshness guarantee',
        amount ? { currency: currency(row.currency), totalInitialCost: amount,
          minimumRegistrationYears: term, registrationCost: term === 1 ? amount : undefined } : undefined)];
    });
  },
  async estimate(tld) {
    const row = (await queryApi('domain/pricelist')).find(item => item.tld === tld);
    if (!row || money(row.register) === undefined) return null;
    const term = Number.isInteger(row.registerMinYears) && Number(row.registerMinYears) > 0
      ? Number(row.registerMinYears) : undefined;
    return { currency: currency(row.currency), minimumRegistrationYears: term,
      registrationCost: term === 1 ? money(row.register) : undefined,
      reportedAmount: money(row.register), renewalCost: row.renewMinYears === 1 ? money(row.renew) : undefined,
      transferCost: money(row.transfer), note: 'TLD registration tariff. Multi-year units unspecified.' };
  },
  async resale(query, tlds, limit) {
    // A shorter 'name' is silently ignored by the listing endpoint.
    if (Array.from(query.trim()).length < 3) throw new Error('At least three characters required');
    const params = { name: query, size: String(limit) };
    const offers = await queryApi('listing/list', tlds.length === 1 ? { ...params, tld: tlds[0] } : params);
    const inventory = offers.flatMap(row => {
      if (typeof row.name !== 'string' || !['listing', 'auction'].includes(String(row.type))) return [];
      return [{ domain: row.name, kind: row.type === 'auction' ? 'auction high bid' : 'listing',
        price: money(row.price) || undefined, currency: currency(row.currency), endsAt: endsAt(row.auctionEndTime) }];
    });
    if (inventory.length >= limit) return inventory.slice(0, limit);
    const expiring = await queryApi('buyer/expiring/domain/list', { ...params, tld: tlds.join(',') }).catch(error => {
      if (!inventory.length) throw error;
      reportPartial('Aftermarket.pl expiring inventory could not be searched');
      return [];
    });
    return [...inventory, ...expiring.flatMap(row => typeof row.name !== 'string' ? [] :
      [{ domain: row.name, kind: 'expiring', endsAt: endsAt(row.expiresTime) }])].slice(0, limit);
  },
});
