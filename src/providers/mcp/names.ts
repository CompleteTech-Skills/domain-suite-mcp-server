import { normalizeDomain, splitDomain } from '../../domain-utils.js';

// Some providers expose aftermarket flags only on exact checks. Search for
// the supplied domain, or one normalized seed across the requested suffixes.
export function candidates(query: string, tlds: string[], limit: number): string[] {
  if (/[.。．｡]/.test(query)) {
    const domain = normalizeDomain(query);
    return !tlds.length || tlds.includes(splitDomain(domain).tld) ? [domain] : [];
  }
  const label = query.trim().replace(/\s+/g, '');
  return (tlds.length ? tlds : ['com']).slice(0, limit).map(tld => normalizeDomain(`${label}.${tld}`));
}
