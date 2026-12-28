import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { XMLParser } from 'fast-xml-parser';
import { TtlCache } from '../cache.js';
import { json, readText, reportPartial, request, text } from '../http.js';
import type { AvailabilityStatus } from '../types.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { gatehills } from './repeat-fn/gatehills.js';

const fabulous = defineProvider({
  id: 'fabulous', name: 'Fabulous', upstream: 'fabulous',
  credentials: ['FABULOUS_USERNAME', 'FABULOUS_PASSWORD'], batchSize: 1,
  bulk: false, explicitOnly: true, maxRequests: 1,
  notes: ['Requires approved source IPs. Credentials travel in the HTTPS query per the XML reference. Disable URL logging. Excessive checks prohibited.'],
  async check([domain]) {
    const query = new URLSearchParams({
      username: process.env.FABULOUS_USERNAME!, password: process.env.FABULOUS_PASSWORD!, domain,
    });
    const raw = await text('https://api.fabulous.com/checkDomain?' + query);
    // Discard the documented DTD without fetching it. Refuse other declarations.
    const xml = raw.replace(/<!DOCTYPE\s+fabulous\s+SYSTEM\s+"https?:\/\/api\.fabulous\.com\/schema\/fab\.dtd"\s*>/, '');
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Invalid Fabulous XML');
    const parser = new XMLParser({
      ignoreAttributes: false, parseTagValue: false, processEntities: false, maxNestedTags: 10,
      isArray: tag => tag === 'param',
    });
    let body;
    try { body = parser.parse(xml, true)?.fabulous; }
    catch { throw new Error('Invalid Fabulous XML'); }
    const names = body?.request?.params?.param?.filter((p: Record<string, string>) => p?.['@_name'] === 'domain');
    const status = body?.response?.status;
    if (body?.request?.action !== 'checkDomain' || names?.length !== 1 ||
        (status !== '200' && status !== '501')) throw new Error('Fabulous check failed');
    return [result(names[0]['#text'], status === '200' ? 'available' : 'unavailable', 'registrar',
      'Fabulous checkDomain. Registry freshness unspecified.')];
  },
});

// Kouming signs the sorted values (PHP sort(..., SORT_STRING)), not the parameter names.
// The service disallows reusing a timestamp. Serialize exact checks and price reads.
let lastSecond = 0;
async function koumingRead(operation: 'search' | 'price', domainName: string) {
  if (Date.now() < (lastSecond + 1) * 1000) await sleep(1000);
  const now = Math.floor(Date.now() / 1000);
  if (now <= lastSecond) throw new Error('Kouming timestamp in use');
  lastSecond = now;
  const time = String(now);
  const random = randomBytes(4).toString('hex');
  const signature = createHash('md5').update([time, random, process.env.KOUMING_KEY!].sort().join(''))
    .digest('hex').toUpperCase();
  const body = new URLSearchParams({ user: process.env.KOUMING_USER!, time, random, signature, domainName });
  const response = await request('https://api.kouming.com/domainBasis/' + operation,
    { method: 'POST', body }, [], { retry: false });
  const raw = await readText(response);
  try { return JSON.parse(raw); }
  catch { throw new Error('Invalid Kouming response'); }
}

const koumingCodes = new Map<number, AvailabilityStatus>([
  [0, 'available'], [1, 'registered'], [2, 'premium'], [3, 'unavailable'], [100, 'failed'],
]);
const kouming = defineProvider({
  id: 'kouming', name: 'Kouming', upstream: 'kouming',
  credentials: ['KOUMING_USER', 'KOUMING_KEY'], batchSize: 1,
  concurrency: 1, maxRequests: 2, explicitOnly: true, bulk: false, quotes: true,
  notes: ['Enable the API and allowlist your source IP. Prices have unspecified currency and term.'],
  async check([domain]) {
    const data = await koumingRead('search', domain);
    const status = koumingCodes.get(data?.code) ?? 'failed';
    const note = data?.code === 3 ? 'Pending registry deletion.' : 'Kouming registrar check.';
    if (status !== 'available' && status !== 'premium') return [result(domain, status, 'registrar', note)];
    let amount = money(data.data?.price);
    let renewalCost;
    let transferCost;
    if (status === 'available') {
      try {
        const price = await koumingRead('price', domain);
        if (price?.code !== 0 || !price.data) throw new Error('Missing price');
        amount = money(price.data.create);
        renewalCost = money(price.data.renewal);
        transferCost = money(price.data.transferIn);
      } catch {
        reportPartial('Kouming price unavailable');
      }
    }
    // The manual illustrates all-zero placeholder prices, without a currency or duration.
    return [result(domain, status, 'registrar', note, amount ? {
      reportedAmount: amount, renewalCost: renewalCost || undefined, transferCost: transferCost || undefined,
      premium: status === 'premium', currency: 'UNKNOWN', note: 'Term and currency unspecified.',
    } : undefined)];
  },
});

const craneBase = 'https://namecrane.com/api/v1/domains/';
const craneHeaders = () => ({ Authorization: 'Bearer ' + process.env.NAMECRANE_TOKEN! });
const cranePrices = new TtlCache<Record<string, unknown>[]>(0);
const namecrane = defineProvider({
  id: 'namecrane', name: 'NameCrane', upstream: 'namecrane',
  credentials: ['NAMECRANE_TOKEN'], batchSize: 50, quotes: true,
  notes: ['Requires a full-access key restricted by source IP. NameCrane retains a 30-day API log. API prices omit currency.'],
  async check(domains) {
    const items = await json(craneBase + 'check', {
      method: 'POST', headers: { ...craneHeaders(), 'Content-Type': 'application/json' },
      // The default is daily zone data. Only accurate=true asks each registry live.
      body: JSON.stringify({ domains, accurate: true }),
    });
    if (!Array.isArray(items)) throw new Error('Invalid NameCrane response');
    return items.flatMap(row => {
      if (typeof row?.domain !== 'string' || typeof row.available !== 'boolean' ||
          (row.available && typeof row.premium !== 'boolean')) return [];
      const price = money(row.price);
      const renewalCost = money(row.renewal_price);
      return [result(row.domain, !row.available ? 'unavailable' : row.premium ? 'premium' : 'available',
        'registry', 'NameCrane live registry mode.', row.available && (price != null || renewalCost != null) ? {
          currency: 'UNKNOWN', registrationCost: price, renewalCost, minimumRegistrationYears: row.min_years,
          premium: row.premium, note: 'Current sale included when applicable. Currency unspecified.',
        } : undefined)];
    });
  },
  async estimate(tld) {
    const items = await cranePrices.getOrLoad('rates', async () => {
      const rows = await json(craneBase + 'pricing', { headers: craneHeaders() });
      if (!Array.isArray(rows)) throw new Error('Invalid NameCrane pricing');
      return rows;
    });
    const row = items.find(item => item?.tld === tld);
    if (!row) return null;
    const registrationCost = money(row.register_price);
    const renewalCost = money(row.renew_price);
    const transferCost = money(row.transfer_price);
    if (registrationCost == null && renewalCost == null && transferCost == null) return null;
    return { currency: 'UNKNOWN', registrationCost, renewalCost, transferCost,
      minimumRegistrationYears: money(row.min_years), note: 'One-year tier prices. Currency unspecified.' };
  },
});

function nordRead(path: string) {
  return json('https://api.nordname.fi/api/v3/' + path, {
    headers: { Authorization: 'token ' + process.env.NORDNAME_KEY!, Accept: 'application/json' },
  });
}

const nordname = defineProvider({
  id: 'nordname', name: 'NordName', upstream: 'nordname',
  credentials: ['NORDNAME_KEY'], batchSize: 10, quotes: true,
  notes: ['Local limit of ten per request. API prices are in EUR. Registry freshness unspecified.'],
  async check(domains) {
    const rows = await nordRead('domain/availability?' + new URLSearchParams({
      domain: domains.join(','), check_price: 'true',
    }));
    if (!Array.isArray(rows)) throw new Error('Invalid NordName response');
    return rows.flatMap(row => {
      if (typeof row?.domain !== 'string' || typeof row.avail !== 'boolean' || typeof row.is_premium !== 'boolean') return [];
      const reportedAmount = money(row.prices?.register?.price?.net_price);
      return [result(row.domain, !row.avail ? 'unavailable' : row.is_premium ? 'premium' : 'available',
        'registrar', 'NordName availability.', row.avail && reportedAmount != null ? {
          currency: 'EUR', reportedAmount, premium: row.is_premium,
          transferCost: money(row.prices?.transfer?.price?.net_price),
          renewalCost: money(row.prices?.renew?.price?.net_price),
          note: 'Net prices. Registration term unspecified.',
        } : undefined)];
    });
  },
  async estimate(tld) {
    const data = await nordRead('tld/' + encodeURIComponent(tld));
    if (data?.tld !== tld || !data.prices) return null;
    const years = data.technical?.registration_years;
    const minimumRegistrationYears = Array.isArray(years) && years.length > 0 && years.length < 100 &&
      years.every(y => Number.isSafeInteger(y) && y > 0) ? Math.min(...years) : undefined;
    const registrationCost = money(data.prices.registration?.price);
    const renewalCost = money(data.prices.renewal?.price);
    const transferCost = money(data.prices.transfer?.price);
    if (registrationCost == null && renewalCost == null && transferCost == null) return null;
    const standard = money(data.prices.registration?.standard_price);
    return { currency: 'EUR', registrationCost, renewalCost, transferCost, minimumRegistrationYears,
      promotion: standard != null && registrationCost != null && standard > registrationCost
        ? 'Discount from EUR ' + standard : undefined };
  },
});

export const providers: SearchProvider[] = [fabulous, gatehills, kouming, namecrane, nordname];
