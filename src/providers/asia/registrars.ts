import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, reportPartial, text } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

// Some registrars take one label and a list of suffixes. Keep failures local to that label.
export async function byLabel(domains: string[], fetch: (label: string, suffixes: string[]) => Promise<CheckResult[]>) {
  const groups = new Map<string, string[]>();
  for (const domain of domains) {
    const { sld, tld } = splitDomain(domain);
    if (!groups.has(sld)) groups.set(sld, []);
    groups.get(sld)!.push(tld);
  }
  const results: CheckResult[] = [];
  for (const [label, tlds] of groups) {
    try {
      results.push(...await fetch(label, tlds));
    } catch (error) {
      if (groups.size === 1) throw error;
      for (const tld of tlds) results.push(result(`${label}.${tld}`, 'failed', 'registrar', 'Suffix group failed'));
    }
  }
  return results;
}

export const valueDomain = defineProvider({
  id: 'value-domain', name: 'Value Domain', upstream: 'GMO', credentials: ['VALUE_DOMAIN_TOKEN'],
  batchSize: 5, minIntervalMs: 500,
  async check(domains) {
    const query = new URLSearchParams({ domainnames: domains.join(',') });
    const data = await json(`https://api.value-domain.com/v1/domainsearch?${query}`, {
      headers: { Authorization: `Bearer ${process.env.VALUE_DOMAIN_TOKEN}` },
    });
    return z.array(z.object({ domainname: z.string(), status: z.string() })).parse(data?.results).map(row => {
      if (row.status === '210 Domain name available') return result(row.domainname, 'available', 'registry', 'Value Domain 210');
      if (row.status === '211 Domain name not available') return result(row.domainname, 'unavailable', 'registry', 'Value Domain 211');
      return result(row.domainname, 'failed', 'registrar', 'Unknown Value Domain status');
    });
  },
});

async function muumuuSearch(q: string, tlds: string[]) {
  const query = new URLSearchParams({ q });
  if (tlds.length) query.set('tlds', tlds.join(','));
  const { data } = await json(`https://muumuu-domain.com/api/v2/domain-search?${query}`, {
    headers: { Authorization: `Bearer ${process.env.MUUMUU_DOMAIN_TOKEN}` },
  });
  if (data?.truncated) reportPartial('MuuMuu Domain truncated pricing');
  return z.array(z.object({
    fqdn: z.string(), availability: z.string(), 'unavailable-reason': z.string().nullish(),
    currency: z.string().optional(), total: z.unknown(), 'service-fee': z.unknown(), tax: z.unknown(),
  })).parse(data?.results);
}

export const muumuu = defineProvider({
  id: 'muumuu-domain', name: 'MuuMuu Domain', upstream: 'GMO / JPRS / eNom',
  credentials: ['MUUMUU_DOMAIN_TOKEN'], batchSize: 5, minIntervalMs: 500, quotes: true,
  async check(domains) {
    return byLabel(domains, async (label, tlds) => {
      const data = tlds.length === 1 ? await muumuuSearch(`${label}.${tlds[0]}`, []) : await muumuuSearch(label, tlds);
      return data.map(row => {
        const domain = row.fqdn;
        if (row.availability === 'premium') return result(domain, 'restricted', 'registry', 'Premium, web purchase only');
        if (row.availability === 'unavailable') {
          if (row['unavailable-reason'] === 'registered') return result(domain, 'registered', 'registry', 'Already registered');
          if (row['unavailable-reason'] === 'maintenance') return result(domain, 'unknown', 'registrar', 'Upstream maintenance');
          return result(domain, 'unavailable', 'registry', 'Registration unavailable');
        }
        if (row.availability !== 'available') return result(domain, 'failed', 'registrar', 'Invalid search status');
        const total = money(row.total);
        const fee = money(row['service-fee']);
        const tax = money(row.tax);
        return result(domain, 'available', 'registry', 'MuuMuu Domain registration check',
          row.currency === 'JPY' && total !== undefined ? {
            currency: 'JPY', totalInitialCost: total, feesIncluded: true,
            mandatoryFees: fee === undefined || tax === undefined ? undefined : fee + tax,
            note: 'Inclusive of consumption tax, service fees and applicable promotions. Term unspecified.',
          } : undefined);
      });
    });
  },
  async suggest(query, tlds, limit) {
    if (query.length > 253) return [];
    return (await muumuuSearch(query, tlds.filter(tld => tld.length <= 20).slice(0, 20)))
      .map(row => row.fqdn).slice(0, limit);
  },
});

async function westPost(path: 'domain/query/' | 'info/?act=getprice' | 'oneprice/?act=check', fields: Record<string, string>) {
  const username = process.env.WEST_CN_USERNAME!;
  const secret = process.env.WEST_CN_API_PASSWORD!;
  // ASCII credentials and A-labels are invariant under the API's required GBK encoding.
  if (/[^\x20-\x7e]/.test(username + secret)) throw new Error('West.cn requires ASCII credentials in this client');
  const time = String(Date.now());
  const token = createHash('md5').update(username + secret + time).digest('hex');
  const response = await text(`https://api.west.cn/api/v2/${path}`, {
    method: 'POST', body: new URLSearchParams({ username, time, token, ...fields }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }, 'gbk');
  const data = JSON.parse(response);
  if (data?.result !== 200) throw new Error('West.cn did not return success');
  return data.data;
}

export const west = defineProvider({
  id: 'west-cn', name: 'West.cn', upstream: 'West.cn',
  credentials: ['WEST_CN_USERNAME', 'WEST_CN_API_PASSWORD'], batchSize: 5, minIntervalMs: 250, quotes: true,
  notes: ['Official partners only. ASCII credentials. No drop catching. Resale accepts one exact domain.'],
  async check(domains) {
    return byLabel(domains, async (domain, tlds) => {
      const data = await westPost('domain/query/', { domain, suffix: tlds.map(tld => `.${tld}`).join(',') });
      return z.array(z.object({ name: z.string(), avail: z.number(), price: z.unknown() })).parse(data).map(row => {
        if (row.avail === 0) return result(row.name, 'unavailable', 'registry', 'West.cn declined registration');
        if (row.avail !== 1) return result(row.name, 'failed', 'registrar', 'West.cn lookup failed');
        const amount = money(row.price);
        if (amount !== undefined) return result(row.name, 'premium', 'registry', 'Premium registration', {
          currency: 'UNKNOWN', reportedAmount: amount, premium: true, note: 'West.cn omits term and currency',
        });
        return result(row.name, 'available', 'registry', 'West.cn registration check');
      });
    });
  },
  async estimate(tld) {
    const data = await westPost('info/?act=getprice', { type: 'domain', value: `example.${tld}`, year: '1' });
    if (data?.buyyear !== 1 || money(data.buyprice) === undefined) return null;
    return {
      currency: 'UNKNOWN', registrationCost: money(data.buyprice), renewalCost: money(data.renewprice),
      minimumRegistrationYears: 1, note: 'Standard pricing. Currency unspecified.',
    };
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const data = await westPost('oneprice/?act=check', { domain });
    if (normalizeDomain(data?.domain) !== domain) return [];
    return [{ domain, kind: 'fixed-price', price: money(data.price), currency: 'UNKNOWN' }];
  },
});

export const yoodomain = defineProvider({
  id: 'yoodomain', name: 'YOODOMAIN', upstream: 'yoodomain', credentials: ['YOODOMAIN_API_KEY'],
  batchSize: 1, quotes: true,
  async check([domain]) {
    const data = await json(`https://api.yoodomain.com/v1/domains/availability?domain=${encodeURIComponent(domain)}`, {
      headers: { Authorization: `Bearer ${process.env.YOODOMAIN_API_KEY}`, Accept: 'application/json' },
    });
    const row = z.object({ domain: z.string(), available: z.boolean() }).parse(data);
    if (!row.available) return [result(row.domain, 'unavailable', 'registrar', 'YOODOMAIN reports unavailable')];
    const price = money(data.price);
    return [result(row.domain, 'available', 'registrar', 'YOODOMAIN availability, registry verification unspecified',
      price === undefined ? undefined : {
        currency: typeof data.currency === 'string' ? data.currency : 'UNKNOWN', reportedAmount: price,
        note: 'Provider does not specify term',
      })];
  },
});

async function niceNicRead(params: { action: 'check'; domains: string } | {
  action: 'get_price'; domain: string; type: 'all'; year: '1';
}) {
  const query = new URLSearchParams({ category: 'domain', ...params });
  const data = await json(`https://api.nicenic.net/v2/?${query}`, {
    headers: {
      Authorization: `${process.env.NICENIC_USERNAME}:${process.env.NICENIC_API_SECRET}`, 'Content-Type': 'application/json',
    },
  });
  if (data?.code !== 0) throw new Error('NiceNIC read unsuccessful');
  return data.data;
}

export const nicenic = defineProvider({
  id: 'nicenic', name: 'NiceNIC', upstream: 'nicenic', credentials: ['NICENIC_USERNAME', 'NICENIC_API_SECRET'],
  batchSize: 5, minIntervalMs: 500, quotes: true, notes: ['Check account-specific API v2 limits before bulk use.'],
  async check(domains) {
    const data = await niceNicRead({ action: 'check', domains: domains.join(',') });
    const checks = Object.entries(z.record(z.unknown()).parse(data)).map(([name, status]) => {
      if (status === 'available' || status === 'unavailable') return result(name, status, 'registry', 'NiceNIC realtime check');
      return result(name, 'failed', 'registrar', 'Unrecognised NiceNIC v2 status');
    });
    for (const check of checks) {
      if (check.status !== 'available') continue;
      try {
        const domain = normalizeDomain(check.domain);
        if (domain.length > 60 || !domains.includes(domain)) continue;
        const response = await niceNicRead({ action: 'get_price', domain, type: 'all', year: '1' });
        const rows = z.array(z.object({
          domain: z.string(), type: z.string(), currency: z.string(), price: z.number().nonnegative(),
          is_premium: z.boolean().optional(),
        })).parse(response).filter(row => normalizeDomain(row.domain) === domain);
        const registration = rows.find(row => row.type === 'register');
        if (!registration) throw new Error('Missing NiceNIC registration rate');
        const { currency, is_premium: premium } = registration;
        if (premium) check.status = 'premium';
        check.quote = {
          currency, registrationCost: registration.price, minimumRegistrationYears: 1, premium,
          renewalCost: rows.find(row => row.type === 'renew' && row.currency === currency)?.price,
          transferCost: rows.find(row => row.type === 'transfer' && row.currency === currency)?.price,
        };
      } catch {
        reportPartial('NiceNIC one-year prices unavailable');
      }
    }
    return checks;
  },
});
