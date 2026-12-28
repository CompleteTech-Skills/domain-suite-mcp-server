import { generateBaseNames } from '../../domain-utils.js';
import { json, reportPartial, text } from '../../http.js';
import type { AvailabilityStatus, Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

const base = 'https://www.gatehills.com/api/v1/';
const headers = () => ({ Authorization: 'Bearer ' + process.env.GATEHILLS_KEY! });

// Registry reason text and other untrusted metadata stay local.
type Line = Record<string, unknown> & { domain: string };
async function stream(params: Record<string, string>) {
  const raw = await text(base + 'domains/search/stream?' + new URLSearchParams(params), {
    headers: { ...headers(), Accept: 'application/x-ndjson' },
  });
  const rows: Line[] = [];
  let summary = false;
  for (const entry of raw.split('\n')) {
    if (!entry.trim()) continue;
    if (summary || rows.length > 500) throw new Error('Invalid Gatehills stream');
    let line;
    try { line = JSON.parse(entry); }
    catch { throw new Error('Invalid Gatehills stream'); }
    if (line?.type === 'summary') summary = true;
    else if ((line?.type === 'result' || line?.type === 'suggestion') && typeof line.domain === 'string') {
      rows.push(line);
    }
  }
  if (!summary) reportPartial('Gatehills stream interrupted');
  return rows;
}

function price(value: unknown): Price | undefined {
  if (!value || typeof value !== 'object') return;
  const { currency, icannFee, total, amount } = value as Record<string, unknown>;
  const registrationCost = money(total);
  const mandatoryFees = money(icannFee);
  const baseCost = money(amount);
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || registrationCost == null ||
      (baseCost != null && mandatoryFees != null && Math.abs(baseCost + mandatoryFees - registrationCost) > 1e-6)) return;
  return { currency, registrationCost, mandatoryFees, feesIncluded: true,
    note: 'One year with ICANN fee. VAT may be added. Minimum term unspecified.' };
}

const statuses = new Map<string, AvailabilityStatus>([
  ['AVAILABLE', 'available'], ['PREMIUM', 'premium'], ['TAKEN', 'unavailable'],
  ['UNKNOWN', 'unknown'], ['UNSUPPORTED', 'unsupported'], ['INVALID', 'unsupported'],
  ['TIMEOUT', 'failed'], ['ERROR', 'failed'],
]);

export const gatehills = defineProvider({
  id: 'gatehills', name: 'Gatehills', upstream: 'gatehills',
  credentials: ['GATEHILLS_KEY'], batchSize: 30, quotes: true, concurrency: 1,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 60_000 }],
  notes: ['Requires domains:read. Local cap of 30 names to bound URL size. Only uncached, non-simulated checks can confirm.'],
  async check(domains) {
    const lines = await stream({ domains: domains.join(',') });
    return lines.filter(row => row.type === 'result').map(row => {
      const status = typeof row.status === 'string' ? statuses.get(row.status) : undefined;
      if (!status || row.simulated === true || (row.simulated != null && row.simulated !== false)) {
        return result(row.domain, 'failed', 'registrar', 'Simulated or invalid Gatehills result.');
      }
      const positive = status === 'available' || status === 'premium';
      if ((positive && row.available !== true) || (status === 'unavailable' && row.available !== false)) {
        return result(row.domain, 'failed', 'registrar', 'Inconsistent Gatehills status.');
      }
      const live = row.cached === false && row.simulated === false;
      const quote = positive && price(status === 'premium' ? row.premiumPrice : row.registerPrice);
      const transfer = status === 'unavailable' && price(row.transferPrice);
      const transferQuote = transfer ? {
        currency: transfer.currency, transferCost: transfer.registrationCost, mandatoryFees: transfer.mandatoryFees,
        feesIncluded: true, note: 'Transfer price only. VAT may be added.',
      } : undefined;
      const offer = row.registerOffer as { price?: unknown } | undefined;
      const promo = price(offer?.price);
      return result(row.domain, status, live ? 'registry' : 'registrar',
        live ? 'Gatehills live EPP check.' : 'Cached or unverified Gatehills check.',
        quote ? { ...quote, premium: status === 'premium',
          promotion: promo ? 'Conditional offer ' + promo.currency + ' ' + promo.registrationCost : undefined,
        } : transferQuote);
    });
  },
  async suggest(query, tlds, limit) {
    const q = generateBaseNames(query, 1)[0];
    const rows = await stream({ q, tlds: tlds.slice(0, 60).join(','), suggestions: 'true' });
    return rows.filter(row => row.type === 'suggestion' && row.simulated !== true)
      .slice(0, limit).map(row => row.domain);
  },
  async estimate(tld) {
    const data = await json(base + 'pricing?' + new URLSearchParams({ tlds: tld }), { headers: headers() });
    if (!Array.isArray(data?.tlds)) throw new Error('Invalid Gatehills pricing');
    const row = data.tlds.find((entry: { tld?: unknown }) => entry?.tld === tld);
    const registration = price(row?.register);
    if (!registration || registration.currency !== data.currency) return null;
    const renewal = price(row.renew);
    const transfer = price(row.transfer);
    return { ...registration,
      renewalCost: renewal?.currency === registration.currency ? renewal.registrationCost : undefined,
      transferCost: transfer?.currency === registration.currency ? transfer.registrationCost : undefined };
  },
});
