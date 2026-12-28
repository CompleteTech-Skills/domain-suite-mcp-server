// Registry-specific status services. Only publish registration evidence, never raw WHOIS records.
import { domainToUnicode } from 'node:url';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { reportPartial, text } from '../http.js';
import { defineProvider, result, type SearchProvider } from './base.js';
import { pauseHost, queryTcp } from './eu-registry/tcp.js';
import { lookupRdap } from './rdap.js';
import { dotkiwi, internetnz } from './regional/internetnz.js';
import { registroBr } from './regional/isavail.js';

function availabilityCheck(suffix: string, host: string): NonNullable<SearchProvider['check']> {
  return async ([domain]) => {
    if (!domain.endsWith(suffix)) return [result(domain, 'unsupported', 'registry', 'Outside the registry namespace.')];
    const response = await queryTcp({ host, port: 43, query: domain, limits: [{ count: 20, seconds: 60 }] });
    switch (response.trim()) {
      case 'Available': return [result(domain, 'available', 'registry', 'Registry reports available.')];
      case 'Not Available': return [result(domain, 'unavailable', 'registry', 'Registry reports unavailable.')];
      case 'Priority Hold': return [result(domain, 'restricted', 'registry', 'Priority hold.')];
      case 'Reserved by Registry': return [result(domain, 'reserved', 'registry', 'Reserved by registry.')];
      default: return [result(domain, 'failed', 'registry', 'Unrecognized availability response.')];
    }
  };
}

const aeda = defineProvider({
  id: 'aeda', name: 'aeDA Availability Check', upstream: 'aeda',
  credentials: [], batchSize: 1, bulk: false, explicitOnly: true, maxRequests: 2,
  notes: ['.ae only. Plaintext TCP/43. Excessive queries may cause IP blocking.'],
  check: availabilityCheck('.ae', 'whois-check.aeda.net.ae'),
});

const auda = defineProvider({
  id: 'auda', name: 'auDA Domain Availability Check', upstream: 'auda',
  credentials: [], batchSize: 1,
  notes: ['.au registry check over plaintext TCP/43. Australian eligibility rules apply. Drop times are earliest purge times in UTC.'],
  check: availabilityCheck('.au', 'domaincheck.auda.org.au'),
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.some(tld => tld === 'au' || tld.endsWith('.au'))) return [];
    const matches = [];
    for (const category of ['expired', 'deleted']) {
      let csv: string;
      try {
        csv = await text(`https://droplist.cctld.au/drop-list-domains-${category}-latest.csv`);
      } catch {
        reportPartial(`Missing .au ${category} report.`);
        continue;
      }
      const [header, ...rows] = csv.split(/\r?\n/);
      if (!/^Date,Eligible Purge Time,Domain Name(,Delete Type)?$/.test(header)) {
        reportPartial(`Invalid .au ${category} report.`);
        continue;
      }
      for (const row of rows) {
        const [date, time, raw] = row.split(',');
        if (!raw?.toLowerCase().includes(query.toLowerCase())) continue;
        const endsAt = `${date}T${time}Z`;
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(endsAt) || !(Date.parse(endsAt) > Date.now())) continue;
        try {
          const domain = normalizeDomain(raw);
          if (!domain.endsWith('.au') || (tlds.length && !tlds.includes(splitDomain(domain).tld))) continue;
          matches.push({ domain, kind: category + ' pending purge', endsAt });
        } catch {
          continue;
        }
        if (matches.length === limit) return matches;
      }
    }
    return matches;
  },
});

const zaServers = new Map([
  ['co.za', 'coza-whois.registry.net.za'], ['net.za', 'net-whois.registry.net.za'],
  ['org.za', 'org-whois.registry.net.za'], ['web.za', 'web-whois.registry.net.za'],
  ['capetown', 'whois.nic.capetown'], ['durban', 'whois.nic.durban'], ['joburg', 'whois.nic.joburg'],
]);

const individualLookup = {
  credentials: [], batchSize: 1, bulk: false, explicitOnly: true, maxRequests: 1,
};

function whois(hostFor: (domain: string) => string | undefined): NonNullable<SearchProvider['check']> {
  return async ([domain]) => {
    const host = hostFor(domain);
    if (!host) return [result(domain, 'unsupported', 'whois', 'Outside the registry namespace.')];
    const response = await queryTcp({ host, port: 43, query: domain, limits: [{ count: 5, seconds: 60 }] });
    const names = Array.from(response.matchAll(/^Domain Name:[ \t]*(\S+)[ \t]*$/gmi));
    if (names.length === 1 && normalizeDomain(names[0][1]) === domain && /^Domain Status:[ \t]*\S+/im.test(response)) {
      return [result(domain, 'registered', 'whois', 'Matching WHOIS registration.')];
    }
    return [result(domain, 'unknown', 'whois', 'No matching WHOIS registration evidence.')];
  };
}

const zarc = defineProvider({
  ...individualLookup, id: 'zarc', name: 'ZA Registry Consortium WHOIS', upstream: 'zarc',
  notes: ['Individual plaintext TCP/43 lookup. Commercial reuse requires prior written permission.'],
  check: whois(name => zaServers.get(splitDomain(name).tld)),
});

const ustld = defineProvider({
  ...individualLookup, id: 'ustld', name: 'usTLD WHOIS', upstream: 'whois.nic.us',
  notes: ['Individual plaintext TCP/43 lookup. Legitimate registration interest only. No bulk use or redistribution.'],
  check: whois(name => name.endsWith('.us') ? 'whois.nic.us' : undefined),
});

const nzWhois = defineProvider({
  ...individualLookup, id: 'internetnz-whois', name: 'InternetNZ WHOIS', upstream: 'internetnz',
  notes: ['Individual plaintext TCP/43 lookup. No bulk access or secondary register.'],
  check: whois(name => name.endsWith('.nz') ? 'whois.irs.net.nz' : undefined),
});

const jprs = defineProvider({
  ...individualLookup, id: 'jprs', name: 'JPRS WHOIS', upstream: 'jprs',
  notes: ['Single .jp application check via plaintext TCP/43. Data may lag by a day. No bulk checks.'],
  async check([domain]) {
    if (!domain.endsWith('.jp')) return [result(domain, 'unsupported', 'whois', 'Requires .jp.')];
    const host = 'whois.jprs.jp';
    const response = await queryTcp({ host, port: 43, query: domainToUnicode(domain) + '/e',
      limits: [{ count: 3, seconds: 60 }] });
    if (response.includes('Cannot process your search request.')) {
      pauseHost(host, 300);
      return [result(domain, 'failed', 'whois', 'JPRS temporarily unavailable.')];
    }
    const names = Array.from(response.matchAll(/^(?:a\.[ \t]+)?\[Domain Name\][ \t]+(\S+)[ \t]*$/gmi));
    if (names.length === 1 && normalizeDomain(names[0][1]) === domain) {
      const state = /^(?:[a-z]+\.[ \t]+)?\[Status\][ \t]+([a-z-]+)/im.exec(response)?.[1]?.toLowerCase();
      if (state && ['active', 'registered', 'connected'].includes(state)) {
        return [result(domain, 'registered', 'whois', 'Matching JPRS registration. May lag by one day.')];
      }
      if (state === 'reserved' || state === 'user-reserved') {
        return [result(domain, 'reserved', 'whois', 'Reserved in JPRS WHOIS.')];
      }
    }
    return [result(domain, 'unknown', 'whois', 'No conclusive JPRS WHOIS status.')];
  },
});

// The Open Data Portal defines the returned XML fields but not a stable wrapper.
// Require a unique successful result and matching name with a registration date.
const parser = new XMLParser({ processEntities: false, parseTagValue: false });
function uniqueField(data: unknown, field: string) {
  const pending = [data];
  let found: string | undefined;
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, entry] of Object.entries(value)) {
      if (key === field) {
        if (found !== undefined || typeof entry !== 'string') return undefined;
        found = entry;
      } else if (entry && typeof entry === 'object') pending.push(entry);
    }
  }
  return found;
}

const kisa = defineProvider({
  id: 'kisa', name: 'KISA WHOIS Open Data', upstream: 'kisa',
  credentials: ['KISA_DATA_SERVICE_KEY'], batchSize: 1, bulk: false,
  rateLimits: [{ units: 'requests', limit: 100_000, windowMs: 86_400_000 }],
  notes: ['.kr and .한국 only. Use the decoded service key from data.go.kr.'],
  async check([domain]) {
    const unicode = domainToUnicode(domain);
    if (!/\.(?:kr|한국)$/u.test(unicode)) return [result(domain, 'unsupported', 'whois', 'Requires .kr or .한국.')];
    const params = new URLSearchParams({ query: unicode, serviceKey: process.env.KISA_DATA_SERVICE_KEY!, answer: 'xml' });
    const xml = await text(`https://apis.data.go.kr/B551505/whois/domain_name?${params}`);
    if (xml.length > 65_536 || /<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) {
      return [result(domain, 'failed', 'whois', 'Invalid WHOIS document.')];
    }
    const data: unknown = parser.parse(xml);
    const name = uniqueField(data, 'name');
    const date = uniqueField(data, 'regDate');
    if (uniqueField(data, 'result_code') === '10000' && name && normalizeDomain(name) === domain &&
        date && /^\d{4}\.\s*\d{1,2}\.\s*\d{1,2}\.?$/.test(date)) {
      return [result(domain, 'registered', 'whois', 'Matching KISA registration.')];
    }
    return [result(domain, 'failed', 'whois', 'No verifiable KISA registration record.')];
  },
});

// Documented directly by KazNIC, absent from the IANA DNS bootstrap at review.
const kaznic = defineProvider({
  id: 'kaznic', name: 'KazNIC RDAP', upstream: 'rdap.nic.kz',
  credentials: [], batchSize: 1, bulk: false,
  notes: ['Direct .kz lookup. A missing registration object is inconclusive.'],
  async check([domain]) {
    if (!domain.endsWith('.kz')) return [result(domain, 'unsupported', 'rdap', 'Requires .kz.')];
    return lookupRdap(domain, new URL('https://rdap.nic.kz/'));
  },
});

const mynic = defineProvider({
  ...individualLookup, id: 'mynic', name: 'MYNIC RDAP', upstream: 'rdap.mynic.my',
  notes: ['Individual .my registration lookups via Tucows Registry. No bulk access.'],
  async check([domain]) {
    if (!domain.endsWith('.my')) return [result(domain, 'unsupported', 'rdap', 'Requires .my.')];
    return lookupRdap(domain, new URL('https://rdap.mynic.my/rdap/'));
  },
});

const chile = defineProvider({
  id: 'nic-chile', name: 'NIC Chile deleted domains', upstream: 'nic-chile', credentials: [], batchSize: 1,
  notes: ['Weekly .cl deletion list filtered locally. Verify each name with a registrar before use.'],
  async suggest(query, tlds, limit) {
    if (!tlds.includes('cl')) return [];
    const file = await text('https://www.nic.cl/registry/Eliminados.do?t=1s&f=txt');
    const [header, ...rows] = file.split(/\r?\n/);
    if (!/^Fecha Consulta: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(header)) {
      throw new Error('Unexpected registry list header.');
    }
    const names = new Set<string>();
    const term = query.toLowerCase().replace(/\s+/g, '');
    for (const row of rows) {
      if (!row.toLowerCase().includes(term)) continue;
      try {
        const domain = normalizeDomain(row);
        if (domain.endsWith('.cl')) names.add(domain);
      } catch { continue; }
      if (names.size >= limit) break;
    }
    return [...names];
  },
});

export const providers: SearchProvider[] = [
  internetnz, nzWhois, dotkiwi, auda, aeda, registroBr, kisa, zarc, kaznic, mynic, jprs, ustld, chile,
];
