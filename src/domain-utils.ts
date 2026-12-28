import { domainToASCII, domainToUnicode } from 'node:url';
import { parse } from 'tldts';

function validated(input: string) {
  const invalid = () => new Error('Expected one registrable domain under a public suffix.');
  if (typeof input !== 'string' || input.length > 1024) throw invalid();
  const name = input.trim().replace(/[。．｡]/g, '.').replace(/\.$/, '');
  // The URL parser otherwise silently accepts ports, paths and percent escapes.
  if (/[^\p{L}\p{M}\p{N}.\-\u200c\u200d\u00b7]/u.test(name)) throw invalid();
  const ascii = domainToASCII(name);
  if (!ascii || ascii.length > 253 || ascii.split('.').some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ||
    (label.slice(2, 4) === '--' && !label.startsWith('xn--')))) throw invalid();
  const unicode = domainToUnicode(ascii);
  if (!unicode || /[^\p{L}\p{M}\p{N}.\-\u200c\u200d\u00b7]/u.test(unicode) ||
      /(?<!l)·|·(?!l)/u.test(unicode)) throw invalid();
  const info = parse(ascii, { allowPrivateDomains: false });
  if (!info.isIcann || info.domain !== ascii || !info.publicSuffix || !info.domainWithoutSuffix) throw invalid();
  return { domain: ascii, sld: info.domainWithoutSuffix, tld: info.publicSuffix };
}

export function normalizeDomain(input: string): string {
  return validated(input).domain;
}

export function splitDomain(input: string): { sld: string; tld: string } {
  const { sld, tld } = validated(input);
  return { sld, tld };
}

export function normalizeTld(input: string): string {
  return splitDomain('example.' + input.trim().replace(/^\./, '')).tld;
}

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'at',
  'for',
  'from',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);

export function tokenizeQuery(input: string): string[] {
  return Array.from(
    new Set(
      input
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ')
        .split(/\s+/)
        .map((part) => part.trim())
        .filter((part) => part.length > 1 && !STOP_WORDS.has(part))
    )
  );
}

function abbreviate(parts: string[]): string {
  return parts.map((part) => part[0]).join('');
}

export function generateBaseNames(query: string, maxBaseNames = 12): string[] {
  const words = tokenizeQuery(query);
  if (words.length === 0) {
    throw new Error('The query did not contain any usable words for domain generation.');
  }

  const results = new Set<string>();
  const joined = words.join('');
  const dashed = words.join('-');

  results.add(joined);
  if (words.length > 1) {
    results.add(dashed);
    results.add(words.slice(0, 2).join(''));
    results.add(abbreviate(words));
    results.add(`${words[0]}${words.at(-1) ?? ''}`);
  }

  const prefixes = ['get', 'go', 'join', 'try', 'use'];
  const suffixes = ['app', 'base', 'co', 'hq', 'hub', 'lab', 'now'];

  for (const prefix of prefixes) {
    results.add(`${prefix}${joined}`);
  }

  for (const suffix of suffixes) {
    results.add(`${joined}${suffix}`);
  }

  if (words.length >= 2) {
    results.add(`${words[0]}${suffixes[0]}`);
    results.add(`${words[0]}${words[1][0]}`);
  }

  const valid = new Set<string>();
  for (const item of results) {
    try {
      const label = splitDomain(item + '.com').sld;
      if (label.length >= 3) valid.add(label);
    } catch { /* skip overlong or invalid combinations, including split code points */ }
    if (valid.size >= maxBaseNames) break;
  }
  return [...valid];
}

export function expandDomains(baseNames: string[], tlds: string[]): string[] {
  const results = new Set<string>();

  for (const baseName of baseNames) {
    for (const tld of tlds) {
      results.add(`${baseName}.${tld.toLowerCase()}`);
    }
  }

  return Array.from(results);
}
