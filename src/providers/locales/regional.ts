import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { TtlCache } from '../../cache.js';
import { json, ProviderError, readText, reportPartial, request, text } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import type { AvailabilityStatus, Price } from '../../types.js';

export const bestname = defineProvider({
  id: 'bestname', name: 'Bestname', upstream: 'bestname', credentials: ['BESTNAME_API_KEY'], batchSize: 1,
  async check([domain]) {
    const row = await json('https://www.bestname.ua/api/check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ 'api-key': process.env.BESTNAME_API_KEY, domain }),
    });
    if (row?.success !== true || row.simulation || typeof row.available !== 'boolean') {
      throw new ProviderError('Invalid or simulated Bestname response');
    }
    return [result(domain, row.available ? 'available' : 'unavailable', 'registrar',
      'Bestname availability command. Registry freshness unspecified.')];
  },
});

function internetBsForm(fields: Record<string, string>) {
  return new URLSearchParams({
    ApiKey: process.env.INTERNETBS_API_KEY!, Password: process.env.INTERNETBS_PASSWORD!, ...fields,
  });
}

const internetPrices = new TtlCache<ReadonlyMap<string, string>>(0);

export const internetbs = defineProvider({
  id: 'internetbs', name: 'Internet.bs', upstream: 'internetbs',
  credentials: ['INTERNETBS_API_KEY', 'INTERNETBS_PASSWORD'], batchSize: 1,
  async check([domain]) {
    const data = await json('https://api.internet.bs/Domain/Check', {
      method: 'POST', body: internetBsForm({ Domain: domain, ResponseFormat: 'JSON' }),
    });
    const name = data?.punycode || data?.domain;
    if (typeof name !== 'string' || !['AVAILABLE', 'UNAVAILABLE'].includes(data?.status)) {
      throw new ProviderError('Invalid Internet.bs availability response');
    }
    // realtimeregistration is a property of ordering, not a timestamp for this check.
    return [result(name, data.status === 'AVAILABLE' ? 'available' : 'unavailable',
      'registrar', 'Internet.bs availability command. Registry freshness unspecified.')];
  },
  async estimate(tld) {
    const fields = await internetPrices.getOrLoad('tariffs', async () => {
      const rows = await text('https://api.internet.bs/Account/PriceList/Get', {
        method: 'POST', body: internetBsForm({ ResponseFormat: 'TEXT', Currency: 'USD', version: '1' }),
      });
      const data = new Map<string, string>();
      for (const line of rows.split(/\r?\n/)) {
        const [key, value] = line.split('=');
        if (value) data.set(key.trim().toLowerCase(), value.trim());
      }
      if (data.get('status') !== 'SUCCESS' || data.get('currency') !== 'USD') {
        throw new ProviderError('Missing requested USD price list');
      }
      return data;
    });
    const prices = new Map<string, number | undefined>();
    for (const [key, name] of fields) {
      if (/^product_\d+_name$/.test(key) && name.startsWith('.' + tld + ' ')) {
        prices.set(name.slice(tld.length + 2), money(fields.get(key.replace(/name$/, 'price'))));
      }
    }
    return prices.has('Domain') ? { currency: 'USD', registrationCost: prices.get('Domain'),
      renewalCost: prices.get('Renew'), transferCost: prices.get('Transfer') } : null;
  },
});

async function regeryRequest(path: string, domains?: string[]) {
  const Authorization = process.env.REGERY_API_KEY + ':' + process.env.REGERY_API_SECRET;
  return json('https://api.regery.com/v1/domains/' + path, {
    method: domains ? 'POST' : 'GET', headers: { Authorization, 'Content-Type': 'application/json' },
    body: domains ? JSON.stringify({ domains }) : undefined,
  });
}

async function premiumPrice(domain: string): Promise<Price | undefined> {
  const prices = await regeryRequest(domain + '/essential-premium-price');
  if (!Array.isArray(prices)) return;
  const register = prices.find(p => p?.scope === 'register');
  const currency = register?.currency;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || money(register.price) === undefined) return;
  const amount = (scope: string) => money(prices.find(p => p?.scope === scope && p.currency === currency)?.price);
  return {
    currency, reportedAmount: amount('register'), renewalCost: amount('renew'), transferCost: amount('transfer'),
    premium: true, note: 'Premium fee. Registration period unspecified.',
  };
}

export const regery = defineProvider({
  id: 'regery', name: 'Regery', upstream: 'regery', credentials: ['REGERY_API_KEY', 'REGERY_API_SECRET'],
  batchSize: 10, quotes: true,
  notes: ['Availability uses DNS evidence. Premium fee lookup on individual checks only.'],
  async check(domains) {
    const checks: CheckResult[] = [];
    // A POST must never mix extensions, even for second-level suffixes like co.uk.
    const groups = new Map<string, string[]>();
    for (const name of domains) {
      const { tld } = splitDomain(name);
      if (!groups.has(tld)) groups.set(tld, []);
      groups.get(tld)!.push(name);
    }
    for (const group of groups.values()) {
      try {
        const rows = await regeryRequest('availability', group);
        if (!Array.isArray(rows)) throw new ProviderError('Invalid Regery batch');
        for (const row of rows) {
          if (typeof row?.domain !== 'string') continue;
          let name;
          try { name = normalizeDomain(row.domain); } catch { continue; }
          if (!group.includes(name)) continue;
          const status: AvailabilityStatus = row.result === 'available' ? row.premium === true ? 'premium' : 'available'
            : row.result === 'internal' ? 'registered' : row.result === 'notAvailable' ? 'unavailable'
            : row.result === 'restricted' ? 'restricted' : row.result === 'notSupported' ? 'unsupported' : 'failed';
          const dns = row.source === 'dns';
          checks.push(result(name, status, dns ? 'dns' : 'registrar',
            row.result === 'rateLimit' ? 'Regery request limit' : dns ? 'DNS availability hint only.'
              : 'Regery registrar result. Registry source unconfirmed.'));
        }
      } catch (error) {
        if (error instanceof ProviderError && error.httpStatus === 429) throw error;
        reportPartial('Regery extension check failed');
      }
    }
    if (domains.length === 1 && checks.length === 1 && checks[0].status === 'premium') {
      try {
        checks[0].quote = await premiumPrice(domains[0]);
        if (!checks[0].quote) reportPartial('Missing Regery premium price');
      } catch { reportPartial('Regery premium pricing failed'); }
    }
    return checks;
  },
});

async function yoncu(path: string, body?: object, token?: string) {
  const response = await request('https://www.yoncu.com/api/domain/' + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  });
  const envelope = JSON.parse(await readText(response));
  if (response.headers.has('X-Test-Mode') || !Array.isArray(envelope) || envelope.length !== 2 ||
      envelope[0] !== true || typeof envelope[1] !== 'object' || !envelope[1] || envelope[1].test_mode) {
    throw new ProviderError('Invalid or simulated Yöncü response');
  }
  return envelope[1];
}

function yoncuPrice(data: Record<string, unknown>, exact: boolean): Price | undefined {
  if (money(data?.register) === undefined || typeof data?.currency !== 'string' || !/^[A-Z]{3}$/.test(data.currency)) return;
  return {
    currency: data.currency, reportedAmount: money(data.register), exact,
    registrationCost: exact ? money(data.register) : undefined,
    note: exact ? 'Server calculation requested for one year.' : 'Public TLD rate. Term unspecified.',
  };
}

export const yoncuProvider = defineProvider({
  id: 'yoncu', name: 'Yöncü', upstream: 'yoncu', credentials: [], optional: ['YONCU_TOKEN'],
  batchSize: 1, quotes: true,
  notes: ['Public check and TLD rate. Optional bearer token enables a one-year server calculation.'],
  async check([domain]) {
    const data = await yoncu('check', { domain });
    const [name] = Object.keys(data);
    const row = data[name];
    if (Object.keys(data).length !== 1 || normalizeDomain(name) !== domain || row?.test_mode) {
      throw new ProviderError('Mismatched or simulated domain response');
    }
    const status = row?.status === 1 && row.message === 'AVAILABLE' && row.register?.status === 1
      ? 'available' : 'unknown';
    let quote: Price | undefined;
    const token = process.env.YONCU_TOKEN;
    if (token && status === 'available') {
      try {
        const { tld } = splitDomain(domain);
        const zone = await yoncu('tlds/' + tld);
        if (zone.tld !== tld || !Number.isSafeInteger(zone.id) || zone.id < 1) throw new Error();
        const price = await yoncu('price', {
          ProductCode: 12,
          ProductFeatures: { alan_adi: domain, uzanti_id: zone.id, hizmet_suresi: 1 },
        }, token);
        quote = yoncuPrice({ register: price.price, currency: price.currency }, true);
        if (!quote) reportPartial('Missing Yöncü price');
      } catch { reportPartial('Yöncü price calculation unavailable'); }
    }
    return [result(domain, status, 'registrar', 'Yöncü availability. Registry freshness unspecified.', quote)];
  },
  async estimate(tld) {
    const row = await yoncu('tlds/' + tld);
    return row.tld === tld ? yoncuPrice(row, false) ?? null : null;
  },
});
