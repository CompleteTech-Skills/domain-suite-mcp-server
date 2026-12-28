import { normalizeDomain, splitDomain, tokenizeQuery } from '../../domain-utils.js';
import { json } from '../../http.js';

export function post(url: string, body: object, token?: string) {
  return json(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(token) },
    body: JSON.stringify(body),
  });
}

export function bearer(token?: string): Record<string, string> {
  return token ? { Authorization: 'Bearer ' + token } : {};
}

// Skip malformed records individually. The manager flags missing or repeated names.
export function rows(value: unknown): Array<{ domain: string; [key: string]: unknown }> {
  if (!Array.isArray(value)) throw new Error('Invalid provider collection');
  return value.filter(row => typeof row?.domain === 'string');
}

export function seed(query: string): string {
  const raw = tokenizeQuery(query).join('');
  // Send only a single normalized label when a service expects one name.
  return splitDomain(raw + '.com').sld;
}

export function exactQuery(query: string): string | undefined {
  try { return normalizeDomain(query); } catch { return undefined; }
}
