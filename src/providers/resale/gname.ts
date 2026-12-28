import { createHash } from 'node:crypto';
import { json, ProviderError, reportPartial } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

type ReadOperation = 'domain/check' | 'domain/price' | 'sales/list' | 'bid/list' | 'dropcatch/list';

function post(operation: ReadOperation, data: Record<string, string>) {
  // Gname supplies the API host separately. Only a literal hostname is accepted from operator config.
  const host = process.env.GNAME_API_HOST!;
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host)) {
    throw new ProviderError('Invalid Gname API hostname');
  }
  const params = new URLSearchParams({
    appid: process.env.GNAME_APP_ID!.trim(), gntime: String(Math.floor(Date.now() / 1000)), ...data,
  });
  params.sort();
  // Vendor-required signing scheme. Match PHP urlencode, including its treatment of "*".
  const encoded = params.toString().replaceAll('*', '%2A');
  const token = createHash('md5').update(encoded).update(process.env.GNAME_APP_KEY!).digest('hex').toUpperCase();
  return json('https://' + host + '/api/' + operation, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: encoded + '&gntoken=' + token,
  });
}

export const gname = defineProvider({
  id: 'gname', name: 'Gname', upstream: 'gname', batchSize: 1, quotes: true,
  credentials: ['GNAME_API_HOST', 'GNAME_APP_ID', 'GNAME_APP_KEY'],
  notes: ['Use only the API hostname issued by Gname. Currency and registry freshness are unspecified.'],
  async check([domain]) {
    const { code, data } = await post('domain/check', { domain });
    if (!data || typeof data.domain !== 'string') throw new Error('Invalid response');
    if (code === -1) return [result(data.domain, 'unavailable', 'registrar', 'Registered or reserved at Gname')];
    if (code !== 1) throw new Error('Domain check failed');
    const term = Number.isInteger(data.min_register_period) && data.min_register_period > 0
      ? data.min_register_period : undefined;
    const premium = data.premium === 0 ? false : data.premium === 1 ? true : undefined;
    const amount = money(data.price);
    return [result(data.domain, premium ? 'premium' : 'available', 'registrar',
      'Gname reports registrable without a registry freshness guarantee', amount === undefined ? undefined : {
        currency: 'UNKNOWN', premium, minimumRegistrationYears: term, reportedAmount: amount,
        registrationCost: term === 1 ? amount : undefined, renewalCost: money(data.renew),
      })];
  },
  async estimate(tld) {
    const { code, data } = await post('domain/price', {});
    if (code !== 1 || !Array.isArray(data)) throw new Error('Invalid price list');
    const row = data.find(item => item?.Tld === tld);
    if (!row || money(row.Register) === undefined) return null;
    return { currency: 'UNKNOWN', reportedAmount: money(row.Register), renewalCost: money(row.Renew),
      transferCost: money(row.Transfer), note: 'Gname TLD tariff. Registration period unspecified.' };
  },
  async resale(query, tlds, limit) {
    const params: Record<string, string> = { inc_value: query.trim(), pagesize: limit <= 20 ? '20' : '50' };
    if (tlds.length === 1) params.tld = tlds[0];
    const listings: Listing[] = [];
    for (const [operation, kind] of [
      ['sales/list', 'buy now'], ['bid/list', 'auction high bid'], ['dropcatch/list', 'expiring'],
    ] as const) {
      let response;
      try {
        response = await post(operation, params);
      } catch (error) {
        if (!listings.length) throw error;
        reportPartial('Could not finish Gname inventory search');
        return listings;
      }
      const { code, data } = response;
      if (code !== 1 || !Array.isArray(data)) {
        reportPartial('Gname could not return ' + kind + ' inventory');
        continue;
      }
      for (const item of data) {
        if (typeof item?.domain !== 'string') continue;
        if (operation === 'bid/list' && item.status !== 0) continue;
        // Do not treat approximate or confidential bids as current prices.
        listings.push({
          domain: item.domain, kind,
          price: operation === 'sales/list' || item.price_status === 1 ? money(item.price) : undefined,
          nextBid: operation === 'bid/list' ? money(item.lower_bid) : undefined,
        });
        if (listings.length === limit) return listings;
      }
    }
    return listings;
  },
});
