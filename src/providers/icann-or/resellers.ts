import { createHash } from 'node:crypto';
import { json } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

async function connectGet(command: string, args: Record<string, string> = {}) {
  const params = new URLSearchParams({ APIKey: process.env.CONNECTRESELLER_API_KEY!, ...args });
  return json('https://api.connectreseller.com/ConnectReseller/ESHOP/' + command + '?' + params);
}

export const connect = defineProvider({
  id: 'connectreseller', name: 'ConnectReseller', upstream: 'ownregistrar',
  credentials: ['CONNECTRESELLER_API_KEY'], batchSize: 25, quotes: true,
  notes: ['OwnRegistrar reseller interface. Do not log URLs. The bulk check does not declare a registration currency.'],
  async check(domains) {
    const body = await connectGet('bulkDomainCheck', { websiteNames: domains.join(',') });
    if (body?.responseMsg?.statusCode !== 200 || !Array.isArray(body.responseData)) throw new Error('Invalid reseller result');
    return body.responseData.flatMap((row: Record<string, unknown>) => {
      const domain = row?.websiteName;
      if (typeof domain !== 'string' || typeof row.available !== 'boolean') return [];
      const amount = money(row['registration fees']);
      const premium = row.domainType === 'Premium';
      return [result(domain, row.available ? (premium ? 'premium' : 'available') : 'unavailable',
        'registrar', 'Reseller availability. Registry freshness not specified.',
        row.available && amount !== undefined ? {
          reportedAmount: amount, currency: 'UNKNOWN', premium: row.domainType === 'Standard' ? false : premium || undefined,
          note: 'Unspecified currency and term. Confirm the reseller price before use.',
        } : undefined)];
    });
  },
  async suggest(query, _tlds, limit) {
    const body = await connectGet('domainSuggestion', { keyword: query, maxResult: String(Math.min(limit, 50)) });
    const rows = body?.responseMsg?.registryDomainSuggestionList;
    if (!Array.isArray(rows)) throw new Error('Invalid reseller suggestions');
    return rows.flatMap(item => typeof item?.domainName === 'string' ? [item.domainName] : []);
  },
  async estimate(tld) {
    const body = await connectGet('tldsync/');
    const rows = Array.isArray(body?.responseMsg) ? body.responseMsg : [body?.responseMsg];
    const row = rows.find((item: { tld?: unknown }) => typeof item?.tld === 'string' &&
      item.tld.replace(/^\./, '').toLowerCase() === tld);
    if (!row || money(row.registrationPrice) === undefined) return null;
    const years = money(row.minPeriod);
    return {
      currency: row.currencyCode, reportedAmount: money(row.registrationPrice), minimumRegistrationYears: years,
      registrationCost: years === 1 ? money(row.registrationPrice) : undefined,
      renewalCost: money(row.renewalPrice), transferCost: money(row.transferPrice),
    };
  },
});

// The vendor's v4 partner protocol requires this precise token format.
const md5 = (value: string) => createHash('md5').update(value).digest('hex');
export const onlinenic = defineProvider({
  id: 'onlinenic', name: 'OnlineNIC', upstream: 'onlinenic', batchSize: 1, quotes: true,
  credentials: ['ONLINENIC_USER', 'ONLINENIC_PASSWORD', 'ONLINENIC_API_KEY'],
  async check([domain]) {
    const env = process.env;
    const user = env.ONLINENIC_USER!;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const token = md5(user + md5(env.ONLINENIC_PASSWORD!) + timestamp + 'checkDomain');
    const payload = await json('https://api.onlinenic.com/api4/domain/index.php?command=checkDomain', {
      method: 'POST', body: new URLSearchParams({ user, timestamp, token, apikey: env.ONLINENIC_API_KEY!, domain, op: '1' }),
    });
    const row = payload?.data;
    if (payload?.code !== 1000 || typeof row?.domain !== 'string' || ![1, 0].includes(row.avail)) {
      throw new Error('Invalid OnlineNIC domain check');
    }
    const first = String(row.op) === '1' ? money(row.prices?.['1']) : undefined;
    return [result(row.domain, row.avail ? (row.premium === true ? 'premium' : 'available') : 'unavailable',
      'registrar', 'OnlineNIC availability. Registry freshness not specified.',
      row.avail && first !== undefined ? {
        currency: 'UNKNOWN', registrationCost: first, minimumRegistrationYears: 1,
        premium: typeof row.premium === 'boolean' ? row.premium : undefined,
        note: 'OnlineNIC v4 does not return a currency for domain check prices.',
      } : undefined)];
  },
});
