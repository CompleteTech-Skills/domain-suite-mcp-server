import { domainToUnicode } from 'node:url';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { TtlCache } from '../../cache.js';
import { splitDomain } from '../../domain-utils.js';
import { json, request, text } from '../../http.js';
import type { AvailabilityStatus } from '../../types.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from '../base.js';
import { bearer, canonical, currency, object, rows, years, type Row } from './common.js';
import { spaceship } from './spaceship.js';

// GET (including key) is mandatory. All automated calls must use /apibatch.
async function silo(operation: 'checkRegisterAvailability' | 'getPrices', domains?: string[]) {
  const params = new URLSearchParams({ version: '1', type: 'json', key: process.env.NAMESILO_API_KEY! });
  if (domains) params.set('domains', domains.join(','));
  const data = await json('https://www.namesilo.com/apibatch/' + operation + '?' + params);
  if (data?.reply?.code !== 300 || data.request?.operation !== operation) throw new Error('NameSilo request failed');
  return object(data.reply);
}

function siloNames(input: unknown) {
  // The JSON example uses an object for a single name. Repeated XML domain tags
  // can also be represented as an array under the domain property.
  const entries = Array.isArray(input) ? rows(input) : [object(input)];
  return entries.flatMap(row => Array.isArray(row.domain) ? row.domain : [row.domain])
    .map(canonical).filter(Boolean);
}

// These catalogs return every TLD in one call. Share simultaneous requests only.
const siloPrices = new TtlCache<Row>(0);
const namesilo = defineProvider({
  id: 'namesilo', name: 'NameSilo', upstream: 'namesilo',
  credentials: ['NAMESILO_API_KEY'], batchSize: 40, quotes: true, minIntervalMs: 2000,
  notes: ['Automated GET includes the key and names in the URL. Disable URL logging on proxies.'],
  async check(domains) {
    const data = await silo('checkRegisterAvailability', domains);
    const available = Array.isArray(data.available) ? rows(data.available) : [object(data.available)];
    const checks: CheckResult[] = [];
    for (const row of available) {
      const domain = canonical(row.domain);
      if (!domain) continue;
      const premium = row.premium === 1 ? true : row.premium === 0 ? false : undefined;
      const term = years(row.duration);
      const price = money(row.price);
      checks.push(result(domain, premium ? 'premium' : 'available', 'registrar',
        'NameSilo offers registration. Registry freshness unspecified.', price === undefined ? undefined : {
          currency: 'UNKNOWN', premium, minimumRegistrationYears: term, reportedAmount: price,
          registrationCost: term === 1 ? price : undefined,
          note: 'The API omits the currency. Verify the returned duration and price with the registrar.',
        }));
    }
    for (const domain of siloNames(data.unavailable)) {
      checks.push(result(domain, 'unavailable', 'registrar', 'Registration unavailable.'));
    }
    for (const domain of siloNames(data.invalid)) {
      checks.push(result(domain, 'unsupported', 'registrar', 'Registrar rejected this name.'));
    }
    return checks;
  },
  async estimate(tld) {
    const data = await siloPrices.getOrLoad('prices', () => silo('getPrices'));
    const price = object(data[tld]);
    return money(price.registration) === undefined ? null : {
      currency: 'UNKNOWN', reportedAmount: money(price.registration),
      renewalTermCost: money(price.renew), transferCost: money(price.transfer),
      note: 'Account price list omits the currency and minimum term.',
    };
  },
});

const namebright = defineProvider({
  id: 'namebright', name: 'NameBright', upstream: 'namebright',
  credentials: ['NAMEBRIGHT_ACCESS_TOKEN'], batchSize: 1, quotes: true,
  notes: ['Supply an OAuth access token issued via /auth/token. Refresh outside the server.'],
  async check([domain]) {
    if (!/\.[a-z]{2,6}$/.test(domain)) {
      return [result(domain, 'unsupported', 'registrar', 'Outside the published NameBright TLD syntax.')];
    }
    const response = await request('https://api.namebright.com/purchase/availability/' + domain,
      { headers: bearer(process.env.NAMEBRIGHT_ACCESS_TOKEN!) }, [404]);
    if (response.status === 404) {
      await response.body?.cancel();
      return [result(domain, 'unsupported', 'registrar', 'TLD not sold by NameBright.')];
    }
    const data = object(await response.json());
    const name = canonical(data.domainName);
    if (data.status !== 'AvailableForRegistration') {
      const status = data.status === 'AvailableForRenewal' || data.status === 'Unavailable' ? 'unavailable' : 'failed';
      return [result(name, status, 'registrar', 'No affirmative registration result.')];
    }
    const price = money(data.unitPrice);
    return [result(name, 'available', 'registrar', 'NameBright registration offer. Registry freshness unspecified.',
      price === undefined ? undefined : { currency: 'UNKNOWN', reportedAmount: price,
        note: 'Unit price. API does not state currency or minimum term.' })];
  },
});

const epikXml = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '', processEntities: false, parseTagValue: false,
  isArray: (_, path) => path === 'response.details.domain',
});
const epik = defineProvider({
  id: 'epik', name: 'Epik User API', upstream: 'epik', credentials: ['EPIK_SIGNATURE'], batchSize: 4,
  async check(domains) {
    const body = new URLSearchParams({ METHOD: 'check', SIGNATURE: process.env.EPIK_SIGNATURE! });
    for (const domain of domains) body.append('DOMAINS[]', domain);
    const xml = await text('https://userapi.epik.com/', { method: 'POST', body });
    if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid Epik XML');
    const data = epikXml.parse(xml).response;
    if (data?.result?.code !== '1000') throw new Error('Epik check failed');
    return rows(data.details?.domain).map(row => {
      const status = row.supported === 'false' ? 'unsupported' : row.available === 'true' ? 'available' :
        row.available === 'false' ? 'unavailable' : 'failed';
      return result(canonical(row.name), status, 'registry', 'Epik EPP registration check.');
    });
  },
});

const cloudns = defineProvider({
  id: 'cloudns', name: 'ClouDNS', upstream: 'cloudns',
  credentials: ['CLOUDNS_AUTH_ID', 'CLOUDNS_AUTH_PASSWORD'], batchSize: 2,
  notes: ['Only extensions with a shared label can be batched. Requires a primary API user.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      groups.set(sld, [...(groups.get(sld) ?? []), tld]);
    }
    const checks: CheckResult[] = [];
    for (const [name, tlds] of groups) {
      const body = new URLSearchParams({ 'auth-id': process.env.CLOUDNS_AUTH_ID!,
        'auth-password': process.env.CLOUDNS_AUTH_PASSWORD!, name });
      for (const tld of tlds) body.append('tld[]', tld);
      const data = await json('https://api.cloudns.net/domains/check-available.json', { method: 'POST', body });
      if (data?.status === 'Failed') throw new Error('ClouDNS request rejected');
      for (const group of Array.isArray(data) ? rows(data) : [object(data)]) {
        for (const [key, value] of Object.entries(group)) {
          const domain = canonical(key);
          if (!domain || !tlds.some(tld => domain === name + '.' + tld)) continue;
          const status = value === 1 || value === '1' ? 'available' : value === 0 || value === '0' ? 'unavailable' : 'failed';
          checks.push(result(domain, status, 'registrar', 'ClouDNS registration check. Registry freshness unspecified.'));
        }
      }
    }
    return checks;
  },
});

async function regruQuery(operation: 'get_rereg_data', params: Row): Promise<Row[]>;
async function regruQuery(operation: 'check' | 'get_prices' | 'get_suggest' | 'get_deleted', params: Row): Promise<Row>;
async function regruQuery(operation: string, params: Row) {
  const body = new URLSearchParams({ username: process.env.REGRU_USERNAME!, password: process.env.REGRU_PASSWORD!,
    input_data: JSON.stringify(params), input_format: 'json', output_format: 'json' });
  const data = await json('https://api.reg.ru/api/regru2/domain/' + operation, { method: 'POST', body });
  if (data?.result !== 'success') throw new Error('REG.RU request failed');
  return operation === 'get_rereg_data' ? rows(data.answer) : object(data.answer);
}
const regruPrices = new TtlCache<Row>(0);
const regZones = new Set(['ru', 'su', 'рф']);
const regru = defineProvider({
  id: 'regru', name: 'REG.RU', upstream: 'regru', credentials: ['REGRU_USERNAME', 'REGRU_PASSWORD'],
  batchSize: 9, quotes: true, minIntervalMs: 1000, concurrency: 1,
  async check(domains) {
    const data = await regruQuery('check', { domains: domains.map(dname => ({ dname })), premium_as_taken: 0 });
    return rows(data.domains).map(row => {
      const domain = canonical(row.dname);
      if (row.result === 'Available' && !row.error_code) {
        const premium = row.is_premium === '1' || row.is_premium === 1;
        return result(domain, premium ? 'premium' : 'available', 'registrar',
          'REG.RU registration check. Registry freshness unspecified.',
          premium && money(row.price) !== undefined ? { premium, currency: currency(row.currency),
            registrationCost: money(row.price), renewalCost: money(row.renew_price) } : undefined);
      }
      const errors = new Map<string, AvailabilityStatus>([
        ['DOMAIN_ALREADY_EXISTS', 'registered'], ['TLD_DISABLED', 'unsupported'],
        ['DOMAIN_STOP_LIST', 'restricted'], ['DOMAIN_BAD_NAME', 'restricted'],
        ['DOMAIN_INVALID_LENGTH', 'restricted'], ['HAVE_MIXED_CODETABLES', 'restricted'],
      ]);
      return result(domain, errors.get(String(row.error_code)) ?? 'failed', 'registrar',
        'REG.RU did not offer this name for registration.');
    });
  },
  async estimate(tld) {
    const data = await regruPrices.getOrLoad('prices', () => regruQuery('get_prices', { show_renew_data: 1 }));
    const prices = object(data.prices);
    const row = object(prices[tld] ?? prices[domainToUnicode(tld)]);
    return money(row.reg_price) === undefined ? null : { currency: currency(data.currency),
      registrationCost: money(row.reg_price), renewalCost: money(row.renew_price),
      minimumRegistrationYears: years(row.reg_min_period), note: 'Annual catalog rate. IDN prices may differ.' };
  },
  async suggest(query, tlds, limit) {
    const [word, additional_word] = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!word) return [];
    const zones = tlds.map(tld => domainToUnicode(tld)).filter(zone =>
      regZones.has(zone) || ['com', 'info', 'name', 'net', 'org'].includes(zone));
    if (!zones.length) return [];
    const data = await regruQuery('get_suggest', { word, additional_word, tlds: zones });
    const suggestions = new Set<string>();
    for (const item of rows(data.suggestions)) {
      if (typeof item.name !== 'string' || !Array.isArray(item.avail_in)) continue;
      for (const zone of item.avail_in) {
        if (!zones.includes(zone)) continue;
        const domain = canonical(item.name + '.' + zone);
        if (domain) suggestions.add(domain);
        if (suggestions.size >= limit) return [...suggestions];
      }
    }
    // Only query the latest deleted-name snapshot for the three supported
    // suffixes, and never turn its NOT REGISTERED flag into confirmation.
    const recent = zones.filter(zone => regZones.has(zone));
    if (recent.length) {
      const deleted = await regruQuery('get_deleted', { tlds: recent, hidereg: 1 }).catch(() => null);
      if (Array.isArray(deleted?.domains)) for (const item of rows(deleted.domains)) {
        const domain = canonical(item.domain_name);
        if (domain && item.registered === 'NOT REGISTERED' && domainToUnicode(domain).split('.')[0].includes(word)) {
          suggestions.add(domain);
        }
        if (suggestions.size >= limit) break;
      }
    }
    return [...suggestions];
  },
  async resale(query, tlds, limit) {
    const zones = tlds.map(tld => domainToUnicode(tld)).filter(zone => regZones.has(zone));
    if (tlds.length && !zones.length) return [];
    const entries = await regruQuery('get_rereg_data', {
      dname_matching: query, zone: zones.length === 1 ? zones[0] : undefined, limit_from: 0,
    });
    return entries.flatMap(row => {
      const domain = canonical(row.dname);
      if (!domain || (tlds.length && !tlds.includes(splitDomain(domain).tld))) return [];
      // price is the bid ceiling, not a purchase offer. Only expose an actual bid.
      return [{ domain, kind: 'expiring, latest bid', price: money(row.bid), currency: 'UNKNOWN' }];
    }).slice(0, limit);
  },
});

export const accounts: SearchProvider[] = [spaceship, namesilo, namebright, epik, cloudns, regru];
