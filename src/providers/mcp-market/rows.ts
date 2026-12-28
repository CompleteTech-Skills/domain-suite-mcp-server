import { normalizeDomain } from '../../domain-utils.js';

export type Row = Record<string, unknown>;

export function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// A few discovery contracts describe a list without specifying its envelope.
// Accept one unambiguous list, never prose, links or nested recommendations.
export function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (object(value)) {
    const arrays = Object.values(value).filter(Array.isArray);
    if (arrays.length === 1) return arrays[0];
  }
  throw new Error('Invalid domain list');
}

export function rows<T>(value: unknown, parse: (row: Row, domain: string) => T,
  key = 'domain'): T[] {
  if (!Array.isArray(value)) throw new Error('Missing domain rows');
  const result: T[] = [];
  for (const row of value) {
    if (!object(row) || typeof row[key] !== 'string') continue;
    let domain;
    try { domain = normalizeDomain(row[key]); } catch { continue; }
    result.push(parse(row, domain));
  }
  if (value.length && !result.length) throw new Error('Invalid domain rows');
  return result;
}

export function date(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d(T|$)/.test(value) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
}

export function bearer(token: string) {
  return { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'application/json' };
}

export const quota = (limit: number, windowMs = 60_000) => ({ units: 'requests' as const, limit, windowMs });
