import { ProviderError, readText } from '../../http.js';
import type { PriceQuote } from '../../types.js';

// These two APIs quote in major units. Never round fractional cents into a guard.
export function initialTotal(first?: number, years?: number, later?: number) {
  if (first == null || years == null) return undefined;
  if (years === 1) return first;
  if (later == null || first !== Math.round(first * 100) / 100 || later !== Math.round(later * 100) / 100) return undefined;
  const cents = Math.round(first * 100) + (years - 1) * Math.round(later * 100);
  return Number.isSafeInteger(cents) ? cents / 100 : undefined;
}

export function standardRegistration(quote: PriceQuote, registrar: 'porkbun' | 'cloudflare') {
  const { totalInitialCost: total, minimumRegistrationYears: years } = quote;
  return quote.registrar === registrar && quote.available === true && quote.exact &&
    quote.premium === false && quote.currency === 'USD' && total != null && total > 0 &&
    Number.isSafeInteger(Math.round(total * 100)) && Math.round(total * 100) / 100 === total &&
    years != null && Number.isInteger(years) && years >= 1 && years <= 10;
}

export async function readPayload(response: Response) {
  const body = await readText(response);
  if (!body && response.status === 404 &&
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/rdap+json') {
    return { errorCode: 404 };
  }
  try { return JSON.parse(body); } catch { throw new ProviderError('Invalid JSON response'); }
}
