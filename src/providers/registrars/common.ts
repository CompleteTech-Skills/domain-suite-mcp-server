import { normalizeDomain } from '../../domain-utils.js';
import { money } from '../base.js';

export type Row = Record<string, unknown>;

export function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

export function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error('Missing response list');
  return value.map(object);
}

export function canonical(value: unknown): string {
  if (typeof value === 'string') {
    try { return normalizeDomain(value); } catch { /* Omitted or malformed name */ }
  }
  return '';
}

export function years(value: unknown): number | undefined {
  const n = money(value);
  return n && Number.isInteger(n) && n <= 100 ? n : undefined;
}

export function cents(value: unknown): number | undefined {
  const n = money(value);
  return n !== undefined && Number.isSafeInteger(n) ? n / 100 : undefined;
}

export function currency(value: unknown): string {
  return typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toUpperCase() : 'UNKNOWN';
}

export function post(body: unknown, headers: Record<string, string>): RequestInit {
  return { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export function bearer(token: string): Record<string, string> {
  return { Accept: 'application/json', Authorization: 'Bearer ' + token };
}
