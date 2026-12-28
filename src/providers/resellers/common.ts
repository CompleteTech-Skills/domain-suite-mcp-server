import type { Price } from '../../types.js';
import { money } from '../base.js';

export function basic(user: string, password: string) {
  return { Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') };
}

export function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

export function currency(value: unknown): string {
  return typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toUpperCase() : 'UNKNOWN';
}

export function years(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

// Only a single-year term establishes a first-year price. A reported amount
// without any known term is retained for display but cannot win a comparison.
export function termPrice(amount: unknown, code: unknown, term: unknown, premium?: boolean): Price | undefined {
  const price = money(amount);
  if (price === undefined) return;
  const result: Price = { currency: currency(code), premium };
  if (years(term)) {
    result.minimumRegistrationYears = term;
    result.totalInitialCost = price;
    if (term === 1) result.registrationCost = price;
  } else {
    result.reportedAmount = price;
  }
  return result;
}
