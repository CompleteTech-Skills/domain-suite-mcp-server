/** Registration searches only. Secondary inventory uses resale(), never an affirmative check. */
import { domainToASCII } from 'node:url';
import { generateBaseNames, splitDomain } from '../domain-utils.js';
import { json } from '../http.js';
import type { Price } from '../types.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { bearer, canonical, currency, object, post, rows, years, type Row } from './registrars/common.js';
import { accounts } from './registrars/accounts.js';
import { unstoppable } from './registrars/unstoppable.js';

function shortestPeriod(value: unknown): Row | undefined {
  if (!Array.isArray(value)) return;
  return rows(value).filter(row => row.term === 'YEAR' && years(row.period))
    .sort((a, b) => Number(a.period) - Number(b.period))[0];
}

// GoDaddy Simple Money uses the currency's ISO 4217 exponent (JPY 0,
// USD 2, TND 3). Unknown codes have no safe default implied decimal.
const currencyCodes = new Set(Intl.supportedValuesOf('currency'));
function minorAmount(amount: Row): number | undefined {
  const code = currency(amount.currencyCode);
  const value = money(amount.value);
  if (!currencyCodes.has(code) || value === undefined || !Number.isSafeInteger(value)) return;
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency: code })
    .resolvedOptions().maximumFractionDigits;
  return digits === undefined ? undefined : value / 10 ** digits;
}

function goDaddyEstimate(entry: Row): Price | undefined {
  const term = shortestPeriod(entry.prices);
  if (!term) return;
  const amount = object(term.price);
  const total = minorAmount(amount);
  if (total === undefined) return;
  const first = object(term.firstTermPrice);
  const renewal = object(term.renewalPrice);
  const firstYear = term.period === 1 ? total :
    first.currencyCode === amount.currencyCode ? minorAmount(first) : undefined;
  return {
    exact: false, currency: currency(amount.currencyCode), minimumRegistrationYears: years(term.period),
    registrationCost: firstYear, totalInitialCost: total, premium: entry.inventory === 'REGISTRY_PREMIUM',
    renewalTermCost: renewal.currencyCode === amount.currencyCode ? minorAmount(renewal) : undefined,
    renewalCost: term.period === 1 && renewal.currencyCode === amount.currencyCode ? minorAmount(renewal) : undefined,
    promotion: first.value !== undefined ? 'Discounted first term' : undefined,
    feesIncluded: false, note: 'Indicative registration price, excluding ICANN fees and tax.',
  };
}

const goDaddyBase = 'https://api.godaddy.com/v3/domains/';
const goDaddyAuth = () => bearer(process.env.GODADDY_PAT!);

// Free, read-only, account-default pricing. Never request a registration or
// retain the returned capability token, resolved contact data or agreements.
async function lockedRate(domain: string, period: number) {
  const response = object(await json(goDaddyBase + 'registration-quotes', post({ domain, period }, goDaddyAuth())));
  if (canonical(response.domain) !== domain) return;
  if (response.available === false) return result(domain, 'unavailable', 'registry', 'Registration quote declined.');
  if (response.available !== true || response.period !== period ||
      (response.inventory !== 'REGISTRY' && response.inventory !== 'REGISTRY_PREMIUM') ||
      (response.fees !== undefined && (!Array.isArray(response.fees) || response.fees.length)) ||
      typeof response.expiresAt !== 'string' || !(Date.parse(response.expiresAt) > Date.now())) return;
  const price = object(response.price);
  const total = minorAmount(price);
  if (total === undefined) return;
  const renewal = object(response.renewalPrice);
  const renewalTermCost = renewal.currencyCode === price.currencyCode ? minorAmount(renewal) : undefined;
  const premium = response.inventory === 'REGISTRY_PREMIUM';
  return result(domain, premium ? 'premium' : 'available', 'registry', 'GoDaddy confirmed the registration quote.', {
    currency: currency(price.currencyCode), minimumRegistrationYears: period,
    totalInitialCost: total, registrationCost: period === 1 ? total : undefined,
    renewalTermCost, renewalCost: period === 1 ? renewalTermCost : undefined,
    premium, feesIncluded: false, note: 'Registration rate excludes ICANN charges and tax. Renewal is indicative.',
  });
}

async function goDaddySuggestions(query: string, tlds: string[], limit: number, marketplace = false) {
  const params = new URLSearchParams({ query: query.slice(0, 100), pageSize: String(Math.min(50, limit)) });
  if (tlds.length) params.set('tlds', tlds.join(','));
  if (marketplace) params.set('sources', 'PREMIUM');
  const data = await json(goDaddyBase + 'suggestions?' + params, { headers: goDaddyAuth() });
  return rows(data.items);
}

const godaddy = defineProvider({
  id: 'godaddy', name: 'GoDaddy Domains v3', upstream: 'godaddy',
  requestsPerBatch: 2,
  credentials: ['GODADDY_PAT'], batchSize: 25, estimates: true, quotes: true,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  async check(domains) {
    const data = await json(goDaddyBase + 'check-availability',
      post({ domains, optimizeFor: 'ACCURACY' }, goDaddyAuth()));
    const items = rows(data.items);
    return Promise.all(items.map(async item => {
      const name = canonical(item.domain);
      if (item.error || typeof item.available !== 'boolean') {
        return result(name, object(item.error).name === 'UNSUPPORTED_TLD' ? 'unsupported' : 'failed',
          'registrar', 'GoDaddy could not check the name.');
      }
      if (item.inventory === 'PREMIUM') {
        return result(name, 'unavailable', 'indexed', 'Third-party marketplace inventory.');
      }
      const quote = item.available ? goDaddyEstimate(item) : undefined;
      if (domains.length === 1 && items.length === 1 && domains[0] === name && quote?.minimumRegistrationYears) {
        const confirmed = await lockedRate(name, quote.minimumRegistrationYears).catch(() => undefined);
        if (confirmed) return confirmed;
      }
      if (item.definitive !== true) {
        return result(name, 'unknown', 'indexed', 'Availability came from a cached zone lookup.', quote);
      }
      if (!item.available) return result(name, 'unavailable', 'registry', 'Registry check returned unavailable.');
      if (item.inventory !== 'REGISTRY' && item.inventory !== 'REGISTRY_PREMIUM') {
        return result(name, 'unknown', 'registrar', 'Inventory type was not identified.');
      }
      return result(name, item.inventory === 'REGISTRY_PREMIUM' ? 'premium' : 'available',
        'registry', 'GoDaddy definitive registry check.', quote);
    }));
  },
  async suggest(query, tlds, limit) {
    return (await goDaddySuggestions(query, tlds, limit))
      .filter(row => row.inventory !== 'PREMIUM').map(row => canonical(row.domain));
  },
  async resale(query, tlds, limit) {
    return (await goDaddySuggestions(query, tlds, limit, true)).filter(row => row.inventory === 'PREMIUM').map(row => {
      const term = shortestPeriod(row.prices);
      const fee = Array.isArray(term?.fees) ?
        rows(term.fees).find(item => item.type === 'ONE_TIME_PREMIUM_DOMAIN_PURCHASE') : undefined;
      const amount = object(fee?.fee);
      return { domain: canonical(row.domain), kind: 'aftermarket acquisition fee', price: minorAmount(amount),
        currency: currency(amount.currencyCode) };
    });
  },
});

const nameBase = 'https://api.name.com/core/v1/';
function nameAuth() {
  const credentials = process.env.NAMECOM_USERNAME + ':' + process.env.NAMECOM_TOKEN;
  return { Authorization: 'Basic ' + Buffer.from(credentials).toString('base64') };
}

async function nameSearch(keyword: string, tlds: string[], purchaseType?: 'registration') {
  const body = { keyword, purchaseType, timeout: 3000, tldFilter: tlds.length ? tlds : undefined };
  return rows((await json(nameBase + 'domains:search', post(body, nameAuth()))).results)
    .filter(item => item.purchasable === true);
}

async function nameQuote(domain: string, row: Row, single: boolean): Promise<Price | undefined> {
  const premium = row.premium === true;
  // Discovery prices are list totals for an unspecified minimum term. Keep bulk checks batched.
  if (single) {
    const term = splitDomain(domain).tld === 'ai' ? 2 : 1;
    const price = await json(nameBase + 'domains/' + domain + ':getPricing?years=' + term,
      { headers: nameAuth() }).catch(() => null);
    const total = money(price?.purchasePrice);
    if (total !== undefined) {
      return {
        currency: 'USD', minimumRegistrationYears: term, totalInitialCost: total,
        registrationCost: term === 1 ? total : undefined, premium: premium || price.premium === true,
        renewalCost: term === 1 ? money(price.renewalPrice) : undefined, renewalTermCost: money(price.renewalPrice),
        transferCost: money(price.transferPrice),
        note: 'Registration total for the specified term. Transfer uses its own minimum term.',
      };
    }
  }
  const total = money(row.purchasePrice);
  if (total !== undefined) return { exact: false, currency: 'USD', totalInitialCost: total, premium,
    renewalTermCost: money(row.renewalPrice),
    note: 'Discovery estimate for the minimum term. Compare this name individually for a term quote.' };
}

const namecom = defineProvider({
  id: 'namecom', name: 'Name.com Core', upstream: 'namecom',
  credentials: ['NAMECOM_USERNAME', 'NAMECOM_TOKEN'], batchSize: 50, quotes: true,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 1000 }],
  async check(domains) {
    const data = await json(nameBase + 'domains:checkAvailability',
      post({ domainNames: domains, purchaseType: 'registration' }, nameAuth()));
    const entries = rows(data.results);
    return Promise.all(entries.map(async row => {
      const domain = canonical(row.domainName);
      if (row.purchasable === false) {
        return result(domain, row.reason ? 'unknown' : 'unavailable', 'registrar',
          row.reason ? 'Registrar reported an issue checking availability.' : 'Not offered for registration.');
      }
      if (row.purchasable !== true || row.purchaseType !== 'registration') {
        return result(domain, 'failed', 'registrar', 'Missing explicit registration result.');
      }
      const quote = await nameQuote(domain, row, entries.length === 1 && domains.length === 1 && domains[0] === domain);
      return result(domain, row.premium === true || quote?.premium ? 'premium' : 'available', 'registry',
        'Name.com live registration availability.', quote);
    }));
  },
  async estimate(tld) {
    const data = await json(nameBase + 'tldpricing?' + new URLSearchParams({ tlds: tld, duration: '1' }),
      { headers: nameAuth() });
    const e = rows(data.pricing).find(row => typeof row.tld === 'string' && domainToASCII(row.tld) === tld);
    if (!e || e.duration !== 1 || money(e.registrationPrice) === undefined) return null;
    return { currency: 'USD', minimumRegistrationYears: 1, registrationCost: money(e.registrationPrice),
      renewalCost: money(e.renewalPrice), transferCost: money(e.transferInPrice),
      note: 'Account-level standard TLD pricing for one year.' };
  },
  async suggest(query, tlds, limit) {
    return (await nameSearch(query, tlds, 'registration')).filter(row => row.purchaseType === 'registration')
      .slice(0, limit).map(row => canonical(row.domainName));
  },
  async resale(query, tlds, limit) {
    const inventory = new Set(['aftermarket_s', 'aftermarket_b', 'aftermarket_i', 'expiring', 'backorder']);
    return (await nameSearch(query, tlds)).filter(row => inventory.has(String(row.purchaseType))).slice(0, limit)
      .map(row => ({ domain: canonical(row.domainName), price: money(row.purchasePrice),
        currency: 'USD', kind: String(row.purchaseType) }));
  },
});

const dynadotBase = 'https://api.dynadot.com/restful/v2/domains/';
async function dynadotGet(operation: string, params: Record<string, string>) {
  const response = await json(dynadotBase + operation + '?' + new URLSearchParams(params),
    { headers: bearer(process.env.DYNADOT_API_KEY!) });
  return object(response.data);
}

const dynadot = defineProvider({
  id: 'dynadot', name: 'Dynadot REST v2', upstream: 'dynadot',
  credentials: ['DYNADOT_API_KEY'], batchSize: 5, quotes: true,
  async check(domains) {
    // With timeout set, each response identifies registry vs cache explicitly.
    const response = await dynadotGet('bulk_search', {
      domain_name_list: domains.join(','), show_price: 'true', currency: 'usd', timeout: '5',
    });
    return rows(response.domain_result_list).map(row => {
      const domain = canonical(row.domain_name);
      if (row.details_error_message || typeof row.available !== 'boolean') {
        return result(domain, 'failed', 'registrar', 'Dynadot could not check this name.');
      }
      if (row.source !== 'registry' || row.confidence === 'low') {
        return result(domain, 'unknown', 'indexed', 'No high-confidence registry response.');
      }
      if (!row.available) return result(domain, 'unavailable', 'registry', 'Dynadot registry check.');
      const price = Array.isArray(row.price_list) ? rows(row.price_list).find(p => currency(p.currency) === 'USD') : null;
      const premium = row.premium === 'yes' ? true : row.premium === 'no' ? false : undefined;
      const quote = price && money(price.registration_price) !== undefined ? {
        currency: 'USD', reportedAmount: money(price.registration_price), renewalTermCost: money(price.renewal_price),
        transferCost: money(price.transfer_price), premium, note: 'Registration rate. Minimum duration unspecified.',
      } : undefined;
      return result(domain, premium ? 'premium' : 'available', 'registry', 'Dynadot registry check.', quote);
    });
  },
  async suggest(query, tlds, limit) {
    const label = generateBaseNames(query, 1)[0];
    if (!label || !tlds.length) return [];
    const response = await dynadotGet(label + '.' + tlds[0] + '/suggestion_search',
      { tlds: tlds.join(','), max_count: String(limit) });
    return rows(response.domain_list).map(row => canonical(row.domain_name));
  },
});

export const providers: SearchProvider[] = [godaddy, namecom, dynadot, ...accounts, ...unstoppable];
