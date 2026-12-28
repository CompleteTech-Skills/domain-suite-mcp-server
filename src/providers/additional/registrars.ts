import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, reportPartial, text } from '../../http.js';
import { defineProvider, money, result, type SearchProvider } from '../base.js';

const account = () => {
  const id = process.env.DNSIMPLE_ACCOUNT_ID!;
  if (!/^\d+$/.test(id)) throw new Error('Invalid account');
  return id;
};
const dnsimpleApi = 'https://api.dnsimple.com/v2/';
function dnsimpleHeaders(key: string) {
  return { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' } };
}
const dnsimple = defineProvider({
  id: 'dnsimple', name: 'DNSimple Registrar', upstream: 'dnsimple',
  credentials: ['DNSIMPLE_ACCOUNT_ID', 'DNSIMPLE_TOKEN'], batchSize: 1,
  explicitOnly: true, bulk: false, quotes: true,
  notes: ['Use only before a planned registration or transfer. Use DNSimple Domain Research for screening.'],
  async check([domain]) {
    const root = dnsimpleApi + account() + '/registrar/domains/' + domain;
    const auth = dnsimpleHeaders(process.env.DNSIMPLE_TOKEN!);
    const row = z.object({ domain: z.string(), available: z.boolean(), premium: z.boolean() })
      .parse((await json(root + '/check', auth))?.data);
    if (normalizeDomain(row.domain) !== domain) return [];
    if (!row.available) return [result(domain, 'unavailable', 'registrar', 'DNSimple reported unavailable.')];
    const check = result(domain, row.premium ? 'premium' : 'available', 'registrar',
      'DNSimple pre-registration check. The API does not expose the registry check time.');
    try {
      const price = (await json(root + '/prices', auth))?.data;
      if (normalizeDomain(price?.domain) !== domain || price.premium !== row.premium ||
          money(price.registration_price) == null) throw new Error('Invalid prices');
      check.quote = {
        currency: 'USD', registrationCost: money(price.registration_price), renewalCost: money(price.renewal_price),
        transferCost: money(price.transfer_price), premium: row.premium,
      };
      const tld = splitDomain(domain).tld;
      const details = (await json(dnsimpleApi + 'tlds/' + tld, auth))?.data;
      if (details?.tld === tld && Number.isInteger(details.minimum_registration)) {
        check.quote.minimumRegistrationYears = details.minimum_registration;
      }
    } catch {
      reportPartial('DNSimple price or registration term unavailable.');
    }
    return [check];
  },
});

const dnsimpleResearch = defineProvider({
  id: 'dnsimple-research', name: 'DNSimple Domain Research', upstream: 'dnsimple',
  credentials: ['DNSIMPLE_ACCOUNT_ID', 'DNSIMPLE_RESEARCH_TOKEN'], batchSize: 1,
  bulk: true, metered: true,
  notes: ['Enterprise Domain Research subscription with domain_research_read permission.'],
  async check([domain]) {
    const data = (await json(dnsimpleApi + account() + '/domains/research/status?domain=' + domain,
      dnsimpleHeaders(process.env.DNSIMPLE_RESEARCH_TOKEN!)))?.data;
    const row = z.object({
      domain: z.string(), errors: z.array(z.unknown()),
      availability: z.enum(['available', 'unavailable', 'unknown']),
    }).parse(data);
    if (row.errors.length) return [result(row.domain, 'unknown', 'registrar', 'Domain Research reported errors.')];
    return [result(row.domain, row.availability, 'registrar', 'Domain Research status. Registry freshness not disclosed.')];
  },
});

// Keep Moniker credentials out of URLs. The documented default text format is
// one key=value pair per line. Reject ambiguous duplicate keys.
async function monikerCall(path: 'Domain/Check' | 'Account/Price/List/Get', fields: Record<string, string>) {
  const response = await text('https://api.moniker.com/' + path, {
    method: 'POST', body: new URLSearchParams({
      ApiKey: process.env.MONIKER_API_KEY!, Password: process.env.MONIKER_API_PASSWORD!,
      responseformat: 'TEXT', ...fields,
    }),
  });
  const values = new Map<string, string>();
  for (const line of response.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const pair = /^([a-z0-9_]+)=(.*)$/i.exec(line);
    if (!pair || values.has(pair[1])) throw new Error('Invalid Moniker response');
    values.set(pair[1], pair[2]);
  }
  return values;
}
const monikerPrices = new TtlCache<Map<string, string>>(0);
const moniker = defineProvider({
  id: 'moniker', name: 'Moniker', upstream: 'moniker',
  credentials: ['MONIKER_API_KEY', 'MONIKER_API_PASSWORD'], batchSize: 1,
  async check([domain]) {
    const data = await monikerCall('Domain/Check', { domain });
    const name = data.get('punycode') ?? data.get('domain');
    if (!name) return [];
    const status = data.get('status');
    return [result(name, status === 'AVAILABLE' ? 'available' : status === 'UNAVAILABLE' ? 'unavailable' : 'failed',
      'registrar', 'Registrar status. Real-time registration support does not establish check freshness.')];
  },
  async estimate(tld) {
    const data = await monikerPrices.getOrLoad('list', () => monikerCall('Account/Price/List/Get', { version: '1' }));
    if (data.get('status') !== 'SUCCESS') throw new Error('Invalid Moniker price list');
    const prices = new Map<string, number | undefined>();
    for (const [key, value] of data) {
      if (/^product_\d+_name$/.test(key) && value.startsWith('.' + tld + ' ')) {
        prices.set(value.slice(tld.length + 2), money(data.get(key.replace(/name$/, 'price'))));
      }
    }
    if (prices.get('Domain') == null) return null;
    return { currency: data.get('currency') ?? 'UNKNOWN', registrationCost: prices.get('Domain'),
      renewalCost: prices.get('Renew'), transferCost: prices.get('Transfer') };
  },
});

const easyDns = defineProvider({
  id: 'easydns', name: 'easyDNS', upstream: 'easydns',
  credentials: ['EASYDNS_TOKEN', 'EASYDNS_KEY'], batchSize: 1, quotes: true,
  notes: ['Yearly Lite service bundle only. Taxes reported separately, verify the total with easyDNS.'],
  async check([domain]) {
    const credential = Buffer.from(process.env.EASYDNS_TOKEN! + ':' + process.env.EASYDNS_KEY!).toString('base64');
    const response = await json('https://rest.easydns.net/domains/service/check/' + domain, {
      method: 'POST', headers: { Authorization: 'Basic ' + credential, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: 'lite', min_term: 1, max_term: 1 }),
    });
    if (response?.status !== 200) throw new Error('Invalid easyDNS response');
    const data = z.object({ domain: z.string(), avail: z.boolean(), services: z.array(z.object({
      code: z.string(), pricePeriod: z.number(), pricePeriodName: z.string(),
      isPremium: z.boolean(), currency: z.string(), price: z.unknown(),
      tax1: z.unknown(), tax2: z.unknown(), tax3: z.unknown(),
    })) }).parse(response.data);
    const offer = data.services.find(row => row.code === 'lite' && row.pricePeriod === 1 && row.pricePeriodName === 'year');
    const status = !data.avail ? 'unavailable' : offer?.isPremium ? 'premium' : 'available';
    const record = result(data.domain, status, 'registrar', 'Service eligibility check. Registry source not documented.');
    if (data.avail && offer && money(offer.price) !== undefined) {
      const taxes = [money(offer.tax1), money(offer.tax2), money(offer.tax3)];
      record.quote = {
        currency: offer.currency, premium: offer.isPremium, registrationCost: money(offer.price),
        mandatoryFees: taxes.every(t => t !== undefined) ? Number(taxes.reduce((a, b) => a + b, 0).toFixed(8)) : undefined,
        minimumRegistrationYears: 1, unit: 'major, Lite bundle',
        note: 'Includes Lite DNS service. Tax inclusion is unspecified.',
      };
    }
    return [record];
  },
});

export const registrars: SearchProvider[] = [dnsimple, dnsimpleResearch, moniker, easyDns];
