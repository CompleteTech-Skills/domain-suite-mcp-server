import { json } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';
import { canonical, currency, object, post, rows, years, type Row } from './common.js';

const base = 'https://spaceship.dev/api/v1/';
const headers = () => ({
  'X-API-Key': process.env.SPACESHIP_API_KEY!,
  'X-API-Secret': process.env.SPACESHIP_API_SECRET!,
});

function periods(data: unknown) {
  if (!Array.isArray(data)) return [];
  return rows(data).flatMap(row => {
    const period = object(row.period);
    const length = years(period.value);
    if (period.unit !== 'y' || !length) return [];
    const pair = object(row.priceInDefaultCurrency);
    const price = object(pair.finalPrice);
    const regular = object(pair.regularPrice);
    return [{ length, amount: money(price.amount), currency: currency(price.currency),
      regular: price.currency === regular.currency ? money(regular.amount) : undefined }];
  }).sort((a, b) => a.length - b.length);
}

function priceFor(entry: Row): Price | undefined {
  const prices = object(entry.prices);
  const rate = periods(prices.register)[0];
  if (rate?.amount === undefined || entry.errorCode) return;
  const annual = (op: string) => periods(prices[op]).find(x => x.length === 1 && x.currency === rate.currency)?.amount;
  return {
    currency: rate.currency, totalInitialCost: rate.amount, minimumRegistrationYears: rate.length,
    registrationCost: rate.length === 1 ? rate.amount : undefined, renewalCost: annual('renew'),
    transferCost: annual('transfer'), premium: entry.priceClass === 'premium',
    promotion: rate.regular !== undefined && rate.regular > rate.amount
      ? 'Limited automatic discount from ' + rate.regular + ' ' + rate.currency : undefined,
  };
}

export const spaceship = defineProvider({
  id: 'spaceship', name: 'Spaceship', upstream: 'spaceship',
  credentials: ['SPACESHIP_API_KEY', 'SPACESHIP_API_SECRET'], batchSize: 20, quotes: true,
  minIntervalMs: 1000, estimateCacheMs: 60_000,
  async check(domains) {
    const entries = rows((await json(base + 'domains/available', post({ domains }, headers()))).domains);
    const offered = entries.filter(entry => entry.result === 'available')
      .map(entry => canonical(entry.domain)).filter(domain => domains.includes(domain));
    // Query the current bulk pricing API, not the deprecated premiumPricing array.
    // A failed quote must not discard successful availability checks.
    const quotes = offered.length ? await json(base + 'domains/pricing/query', post({ domains: offered }, headers()))
      .then(data => rows(data.domains)).catch(() => []) : [];
    return entries.map(row => {
      const domain = canonical(row.domain);
      if (row.result === 'available') {
        const match = quotes.filter(item => canonical(item.domain) === domain);
        const price = match.length === 1 ? priceFor(match[0]) : undefined;
        return result(domain, price?.premium ? 'premium' : 'available', 'registrar',
          price ? 'Spaceship registration offer. Registry freshness unspecified.' : 'Spaceship offers registration without pricing.',
          price);
      }
      const status = row.result === 'taken' ? 'registered' : row.result === 'tldNotSupported' ? 'unsupported' : 'failed';
      return result(domain, status, 'registrar', 'Spaceship domain check.');
    });
  },
  async estimate(tld) {
    const entry = object(await json(base + 'tlds/' + tld + '/pricing', { headers: headers() }));
    return entry.tld === tld ? priceFor(entry) ?? null : null;
  },
});
