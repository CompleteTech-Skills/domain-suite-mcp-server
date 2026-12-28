import { normalizeDomain } from './domain-utils.js';
import { money, type CheckResult, type SearchProvider } from './providers/base.js';
import type { AvailabilitySignal, AvailabilityStatus, Price, PriceQuote } from './types.js';

export const FRESH_MS = 60_000;

export function fresh(stamp: string): boolean {
  const age = Date.now() - Date.parse(stamp);
  return age >= 0 && age < FRESH_MS;
}

export function normalizeQuote(provider: SearchProvider, input: Price, checkedAt: string,
  exact: boolean, available?: boolean | null): PriceQuote {
  const currency = typeof input.currency === 'string' && /^[a-z]{3,8}$/i.test(input.currency)
    ? input.currency.toUpperCase() : 'UNKNOWN';
  const quote: PriceQuote = {
    currency, seller: input.seller, registrar: provider.id, registrarName: provider.name, upstream: provider.upstream, checkedAt,
    exact: exact && input.exact !== false, available, unit: input.unit ?? 'major',
    premium: input.premium, promotion: input.promotion, feesIncluded: input.feesIncluded, note: input.note,
  };
  for (const field of ['registrationCost', 'renewalCost', 'transferCost', 'mandatoryFees',
    'totalInitialCost', 'reportedAmount', 'renewalTermCost'] as const) {
    const value = money(input[field]);
    if (value !== undefined) quote[field] = value;
  }
  const years = input.minimumRegistrationYears;
  if (years && Number.isSafeInteger(years) && years > 0) quote.minimumRegistrationYears = years;
  // Years beyond the first can use different rates. Only adapters with
  // documented term semantics may supply a multi-year total.
  if (quote.totalInitialCost === undefined && years === 1 && quote.registrationCost !== undefined) {
    quote.totalInitialCost = quote.registrationCost;
  }
  if (input.mandatoryFees !== undefined && quote.mandatoryFees === undefined) delete quote.totalInitialCost;
  if (quote.mandatoryFees) {
    if (quote.feesIncluded === false && quote.totalInitialCost !== undefined) {
      quote.totalInitialCost = Number((quote.totalInitialCost + quote.mandatoryFees).toFixed(8));
    } else if (quote.feesIncluded !== true) delete quote.totalInitialCost;
  }
  return quote;
}

export function chooseQuote(quotes: PriceQuote[]): PriceQuote | null {
  const exact = quotes.filter(q => q.exact && q.available === true && fresh(q.checkedAt) &&
    q.totalInitialCost !== undefined && q.minimumRegistrationYears && q.currency !== 'UNKNOWN' && (q.feesIncluded !== false || q.mandatoryFees !== undefined));
  const terms = new Set(exact.map(q => JSON.stringify([q.currency, q.unit, q.minimumRegistrationYears])));
  if (terms.size !== 1) return null;
  return exact.sort((a, b) => a.totalInitialCost! - b.totalInitialCost! ||
    a.registrar.localeCompare(b.registrar))[0] ?? null;
}

export type Observation = { domain: string; signal: AvailabilitySignal; quote?: PriceQuote };

export function matchChecks(provider: SearchProvider, domains: string[], rows: CheckResult[],
  checkedAt: string): Observation[] {
  const byName = new Map<string, CheckResult | null>();
  for (const row of rows) {
    let name;
    try { name = normalizeDomain(row.domain); } catch { continue; }
    byName.set(name, byName.has(name) ? null : row);
  }
  return domains.map(domain => {
    const row = byName.get(domain);
    const status = row?.status ?? 'failed';
    const evidence = row?.evidence ?? 'registrar';
    const affirmative = status === 'available' || status === 'premium';
    const negative = ['unavailable', 'registered', 'reserved', 'restricted'].includes(status);
    const signal: AvailabilitySignal = {
      source: provider.id, upstream: row?.upstream ?? provider.upstream, checkedAt: row?.checkedAt ?? checkedAt, status, evidence,
      note: row?.note ?? (row === null ? 'Duplicate batch result' : 'Batch omitted this name'),
      available: !fresh(row?.checkedAt ?? checkedAt) ? null : affirmative && evidence === 'registry' ? true :
        negative && evidence !== 'indexed' && evidence !== 'dns' ? false : null,
    };
    const quote = row?.quote && normalizeQuote(provider, row.quote, signal.checkedAt,
      Boolean(provider.quotes), signal.available);
    if (quote) quote.upstream = signal.upstream;
    return { domain, signal, quote };
  });
}

export function consensus(signals: AvailabilitySignal[]) {
  const active = signals.filter(signal => fresh(signal.checkedAt));
  const positive = active.filter(s => s.available === true && s.evidence === 'registry');
  const negative = active.filter(s => s.available === false);
  const conflict = (positive.length > 0 && negative.length > 0) ||
    (negative.some(s => s.status === 'registered') && negative.some(s => s.status === 'reserved'));
  let status: AvailabilityStatus = 'unknown';
  if (!conflict) {
    if (positive.length) status = positive.some(s => s.status === 'premium') ? 'premium' : 'available';
    else if (negative.length) {
      const order: AvailabilityStatus[] = ['registered', 'reserved', 'restricted', 'unavailable'];
      status = order.find(kind => negative.some(s => s.status === kind)) ?? 'unknown';
    } else if (active.length && active.every(s => s.status === 'failed')) status = 'failed';
    else if (active.length && active.every(s => s.status === 'unsupported')) status = 'unsupported';
  }
  return { status, conflict, consensusAvailable: conflict ? null : positive.length ? true : negative.length ? false : null };
}
