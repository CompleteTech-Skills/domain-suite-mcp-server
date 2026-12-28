import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { result } from '../base.js';

export const currency = z.string().regex(/^[A-Z]{3}$/);
export const candidate = z.object({ domain: z.string().min(3).max(253) });
export const available = candidate.extend({ available: z.boolean() });
export const decimal = z.union([z.number().finite().nonnegative(), z.string().regex(/^\d+(\.\d+)?$/)]);

export function post(body: object, token?: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  };
}

export function unsupported(domain: string) {
  return result(domain, 'unsupported', 'registrar', 'Extension outside the supported catalog');
}

export function sameName(value: string, domain: string) {
  try { return normalizeDomain(value) === domain; } catch { return false; }
}

export function names(rows: { domain: string }[], tlds: string[], limit: number) {
  const hits = new Set<string>();
  for (const row of rows) {
    try {
      if (tlds.includes(splitDomain(row.domain).tld)) hits.add(normalizeDomain(row.domain));
    } catch { continue; }
    if (hits.size >= limit) break;
  }
  return [...hits];
}
