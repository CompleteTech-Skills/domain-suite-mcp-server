import { json } from '../http.js';
import type { AvailabilityStatus, Price } from '../types.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { gandi, gandiRpc } from './cloud/gandi.js';
import { route53 } from './cloud/route53.js';

// The registrar search price covers the entire minimum term. For example,
// a two-year .ai price must not appear as the cost of the first year.
function vercelPrice(years: unknown, purchase: unknown, renewal: unknown, transfer?: unknown): Price | undefined {
  const totalInitialCost = money(purchase);
  if (typeof years !== 'number' || !Number.isSafeInteger(years) || years < 1 || !totalInitialCost) return;
  return {
    currency: 'USD', minimumRegistrationYears: years, totalInitialCost,
    registrationCost: years === 1 ? totalInitialCost : undefined,
    renewalCost: years === 1 ? money(renewal) : undefined,
    renewalTermCost: money(renewal), transferCost: money(transfer),
    note: `USD before applicable taxes. Registration and renewal amounts cover ${years} year(s).`,
  };
}

const vercel = defineProvider({
  id: 'vercel', name: 'Vercel Domains', upstream: 'vercel', credentials: [], batchSize: 200,
  quotes: true, notes: ['Public exact search. A negative may also mean the registrar could not confirm availability.'],
  async check(domains) {
    const data = await json('https://api.vercel.com/v1/registrar/domains/search', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domains }),
    });
    const rows: unknown = data?.results;
    if (!Array.isArray(rows)) throw new Error('Invalid Vercel response');
    return rows.filter(row => typeof row?.domain === 'string').map(row => {
      if (row.available === false) {
        return result(row.domain, 'unknown', 'registry', 'Unavailable or unconfirmed by Vercel');
      }
      if (row.available !== true || typeof row.premium !== 'boolean') {
        return result(row.domain, 'failed', 'registry', 'Invalid Vercel availability result');
      }
      const quote = vercelPrice(row.years, row.price, row.renewalPrice);
      return result(row.domain, row.premium ? 'premium' : 'available', 'registry', 'Vercel registrar search',
        quote && { ...quote, premium: row.premium });
    });
  },
  async estimate(tld) {
    const data = await json(`https://api.vercel.com/v1/registrar/tlds/${encodeURIComponent(tld)}/price`);
    return vercelPrice(data?.years, data?.purchasePrice, data?.renewalPrice, data?.transferPrice) ?? null;
  },
});

function googlePrice(price?: { currencyCode?: string; units?: string; nanos?: number }): Price | undefined {
  if (!price || typeof price.currencyCode !== 'string' || !/^[A-Z]{3}$/.test(price.currencyCode)) return;
  if (price.units === undefined && price.nanos === undefined) return;
  if (price.units !== undefined && (typeof price.units !== 'string' || !/^\d+$/.test(price.units))) return;
  const nanos = price.nanos === undefined ? 0 : price.nanos;
  const units = Number(price.units ?? 0);
  if (!Number.isSafeInteger(units) || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return;
  const yearly = units + nanos / 1e9;
  return { currency: price.currencyCode, registrationCost: yearly, renewalCost: yearly, minimumRegistrationYears: 1 };
}

function cloudDomains(operation: 'searchDomains' | 'retrieveRegisterParameters', params: URLSearchParams) {
  const project = encodeURIComponent(process.env.GOOGLE_CLOUD_PROJECT!);
  const path = `v1/projects/${project}/locations/global/registrations:${operation}`;
  return json(`https://domains.googleapis.com/${path}?${params}`, {
    headers: { authorization: `Bearer ${process.env.GOOGLE_CLOUD_DOMAINS_TOKEN}` },
  });
}

const googleStatuses = new Map<string, AvailabilityStatus>([
  ['AVAILABLE', 'available'], ['UNAVAILABLE', 'unavailable'], ['UNSUPPORTED', 'unsupported'],
  ['UNKNOWN', 'unknown'], ['AVAILABILITY_UNSPECIFIED', 'unknown'],
]);

const google = defineProvider({
  id: 'google-cloud', name: 'Google Cloud Domains', upstream: 'squarespace',
  credentials: ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_DOMAINS_TOKEN'], batchSize: 1, quotes: true,
  notes: ['Project-scoped OAuth token. Exact lookups use the sensitive API quota.'],
  async suggest(query) {
    const data = await cloudDomains('searchDomains', new URLSearchParams({ query }));
    // SearchDomains returns approximate availability. Keep only the names.
    const entries: unknown = data?.registerParameters ?? [];
    if (!Array.isArray(entries)) throw new Error('Invalid Cloud Domains search');
    return entries.flatMap(row => typeof row?.domainName === 'string' ? [row.domainName] : []);
  },
  async check([domainName]) {
    const { registerParameters: entry } = await cloudDomains('retrieveRegisterParameters', new URLSearchParams({ domainName }));
    if (typeof entry?.domainName !== 'string') return [];
    const status = googleStatuses.get(entry.availability) ?? 'failed';
    return [result(entry.domainName, status, 'registry', 'Cloud Domains registration parameters',
      status === 'available' ? googlePrice(entry.yearlyPrice) : undefined)];
  },
});

function azureDomains(operation: 'checkDomainAvailability' | 'listDomainRecommendations', body: object) {
  const subscription = encodeURIComponent(process.env.AZURE_SUBSCRIPTION_ID!);
  const path = `subscriptions/${subscription}/providers/Microsoft.DomainRegistration/${operation}`;
  return json(`https://management.azure.com/${path}?api-version=2024-11-01`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${process.env.AZURE_DOMAINS_TOKEN}`, 'content-type': 'application/json' },
  });
}

const azure = defineProvider({
  id: 'azure', name: 'Azure App Service Domains', upstream: 'godaddy',
  credentials: ['AZURE_SUBSCRIPTION_ID', 'AZURE_DOMAINS_TOKEN'], batchSize: 1,
  notes: ['Requires Azure Resource Manager access. Restoration offers are excluded.'],
  async suggest(keywords, tlds, limit) {
    const page = await azureDomains('listDomainRecommendations', { keywords, maxDomainRecommendations: limit });
    const rows: unknown = page?.value;
    if (!Array.isArray(rows)) throw new Error('Invalid Azure recommendations');
    // Azure documents both NameIdentifier values and bare labels in examples.
    return rows.slice(0, limit).flatMap(row => {
      const name = row?.name;
      if (typeof name !== 'string') return [];
      return name.includes('.') ? [name] : tlds.map(tld => `${name}.${tld}`);
    });
  },
  async check([name]) {
    const data = await azureDomains('checkDomainAvailability', { name });
    if (typeof data?.name !== 'string') return [];
    if (data.domainType === 'SoftDeleted') {
      return [result(data.name, 'restricted', 'registrar', 'Restoration only')];
    }
    if (data.available === false) return [result(data.name, 'unavailable', 'registry', 'Unavailable at Azure')];
    if (data.domainType !== 'Regular' || data.available !== true) {
      return [result(data.name, 'failed', 'registry', 'Unrecognized Azure registration type or availability')];
    }
    return [result(data.name, 'available', 'registry', 'Azure regular registration')];
  },
});

export const providers: SearchProvider[] = [vercel, route53, gandi, gandiRpc, google, azure];
