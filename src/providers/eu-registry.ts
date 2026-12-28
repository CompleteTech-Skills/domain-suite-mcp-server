import { domainToUnicode } from 'node:url';
import { TtlCache } from '../cache.js';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, ProviderError, reportPartial, request, text } from '../http.js';
import type { AvailabilityStatus } from '../types.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from './base.js';
import { adapter as epp } from './epp.js';
import { italyEpp } from './eu-registry/italy.js';
import { pauseHost, queryTcp } from './eu-registry/tcp.js';
import { readPayload } from './legacy/common.js';
import { lookupRdap } from './rdap.js';

// Public status-only services are preferable to contact-record lookups. Each uses a
// separate connection per name. Only accept an affirmative with a valid reply frame.
function signal(domain: string, status: AvailabilityStatus, detail?: string): CheckResult {
  return result(domain, status, 'registry', detail ?? 'Registry domain availability service: ' + status);
}

function matches(value: unknown, domain: string): boolean {
  try { return typeof value === 'string' && normalizeDomain(value) === domain; }
  catch { return false; }
}

function fields(reply: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of reply.split(/\r?\n/u)) {
    const stripped = line.trim();
    if (!stripped) continue;
    if (stripped.startsWith('%') && !/^%%\s*RC\b/iu.test(stripped)) continue;
    const match = stripped.match(/^(?:%%\s*)?(RC|Domain|A-label|Domainname|Status)\s*[:=]\s*(.+)$/iu);
    if (!match || entries.has(match[1].toLowerCase())) return new Map();
    entries.set(match[1].toLowerCase(), match[2].trim());
  }
  return entries;
}

type Service = {
  id: string;
  name: string;
  upstream: string;
  roots: string[];
  host: string;
  query?: (domain: string) => string;
  port?: number;
  limits?: { count: number; seconds: number }[];
  parse: (domain: string, reply: string) => CheckResult;
  note?: string;
};

function statusService({ id, name, upstream, roots, host, query, port, limits, parse, note }: Service) {
  return defineProvider({
    id, name, upstream, batchSize: 1, credentials: [], bulk: false, explicitOnly: true,
    notes: ['Plaintext TCP. Explicit selection sends the exact name to ' + host + '.', ...(note ? [note] : [])],
    async check([domain]) {
      if (!roots.includes(domain.split('.').at(-1)!)) return [signal(domain, 'unsupported')];
      const reply = await queryTcp({ host, port: port ?? 4343, query: query?.(domain) ?? domain, limits });
      return [parse(domain, reply.trim())];
    },
  });
}

const belgium = statusService({
  id: 'dns-belgium', name: 'DNS Belgium DAS', upstream: 'dns-belgium', roots: ['be'],
  host: 'das.dns.be', limits: [{ count: 50, seconds: 60 }],
  parse(domain, reply) {
    const row = fields(reply);
    const rc = row.get('rc');
    if (rc === '-2' || rc === '-3') {
      pauseHost('das.dns.be', rc === '-2' ? 60 : 3600);
      return signal(domain, 'failed', rc === '-2' ? 'DAS query quota reached' : 'DAS access blocked');
    }
    if (rc !== '0' || !matches(row.get('domain'), domain) ||
        (row.has('a-label') && !matches(row.get('a-label'), domain))) return signal(domain, 'failed');
    switch (row.get('status')) {
      case 'AVAILABLE': return signal(domain, 'available');
      case 'REGISTERED': case 'NOT AVAILABLE': return signal(domain, 'registered');
      case 'NOT ALLOWED': return signal(domain, 'restricted');
      default: return signal(domain, 'failed');
    }
  },
});

const italy = statusService({
  id: 'registro-it', name: 'Registro .it DAS', upstream: 'registro-it', roots: ['it'],
  host: 'das.nic.it',
  parse(domain, reply) {
    const row = fields(reply);
    if (!matches(row.get('domain'), domain) || (row.has('rc') && row.get('rc') !== '0')) {
      return signal(domain, 'failed');
    }
    switch (row.get('status')) {
      case 'AVAILABLE': return signal(domain, 'available');
      case 'NOT AVAILABLE': return signal(domain, 'registered');
      case 'UNASSIGNABLE': return signal(domain, 'reserved', 'Geographic or reserved name');
      default: return signal(domain, 'failed');
    }
  },
});

const lithuania = statusService({
  id: 'domreg-lt', name: 'DOMREG DAS', upstream: 'domreg-lt', roots: ['lt'],
  host: 'das.domreg.lt', query: domain => 'get 1.0 ' + domain, limits: [{ count: 10, seconds: 1 }],
  parse(domain, reply) {
    const row = fields(reply);
    if (!matches(row.get('domain'), domain) || (row.has('rc') && row.get('rc') !== '0')) {
      return signal(domain, 'failed');
    }
    switch (row.get('status')) {
      case 'available': return signal(domain, 'available');
      case 'registered': return signal(domain, 'registered');
      case 'reserved': return signal(domain, 'reserved');
      case 'blocked': case 'restrictedDisposal': case 'restrictedRights': return signal(domain, 'restricted');
      case 'pendingCreate': case 'pendingDelete': case 'pendingRelease':
      case 'stopped': case 'outOfService': return signal(domain, 'unavailable', 'Pending or inactive name');
      default: return signal(domain, 'failed');
    }
  },
});

const luxembourg = statusService({
  id: 'dns-lu', name: 'DNS Luxembourg DAS', upstream: 'dns-lu', roots: ['lu'],
  host: 'whois.dns.lu', query: domain => 'GET 1.0 ' + domain,
  note: 'For accredited .lu registrars. Quarantine and pending creation are invisible to DAS.',
  parse(domain, reply) {
    const row = fields(reply);
    if (row.get('rc') !== '0' || !matches(row.get('domainname'), domain)) return signal(domain, 'failed');
    switch (row.get('status')) {
      case 'FREE': return signal(domain, 'unknown', 'No registration detected. EPP must rule out quarantine and pending creation.');
      case 'ACTIVE': return signal(domain, 'registered');
      case 'RESERVED': return signal(domain, 'reserved', 'Registered without active delegation');
      default: return signal(domain, 'failed');
    }
  },
});

// DNS Luxembourg also permits individual status queries via the public WHOIS
// service. Discard all contact data and never use this interface to scan names.
const luxembourgWhois = defineProvider({
  id: 'dns-lu-whois', name: 'DNS Luxembourg WHOIS', upstream: 'dns-lu', credentials: [],
  explicitOnly: true, bulk: false, batchSize: 1, maxRequests: 1,
  rateLimits: [{ units: 'requests', limit: 1, windowMs: 60_000 }],
  notes: ['Plaintext TCP. Only enable after accepting the .lu WHOIS policy. One explicit name per minute.'],
  async check([domain]) {
    if (!domain.endsWith('.lu')) return [result(domain, 'unsupported', 'whois', 'Only .lu is supported')];
    const host = 'whois.dns.lu';
    const body = await queryTcp({ host, port: 43, query: domain, encoding: 'latin1' });
    const names = [...body.matchAll(/^domainname:[ \t]*(.+)$/gimu)];
    const states = [...body.matchAll(/^domaintype:[ \t]*(.+)$/gimu)];
    if (names.length === 1 && states.length === 1 && matches(names[0][1], domain)) {
      switch (states[0][1].trim()) {
        case 'FREE': return [result(domain, 'unknown', 'whois', 'WHOIS reports free. Confirm with a registrar.')];
        case 'ACTIVE': return [result(domain, 'registered', 'whois', 'Active registration')];
        case 'RESERVED': return [result(domain, 'reserved', 'whois', 'Registered and reserved')];
        case 'RESERVED ON HOLD': case 'RESERVED PENDING_DELETE':
          return [result(domain, 'unavailable', 'whois', 'On hold or in quarantine')];
      }
    }
    const delay = /\b(\d+)\s+seconds?\b/iu.exec(body);
    if (/\b(wait|exceeded|quota|blocked)\b/iu.test(body)) {
      pauseHost(host, Math.max(60, delay ? Number(delay[1]) : 3600));
    }
    return [result(domain, 'failed', 'whois', 'Unrecognized or limited WHOIS response')];
  },
});

const switzerland = statusService({
  id: 'switch', name: 'SWITCH Domain Check', upstream: 'switch', roots: ['ch', 'li'],
  host: 'whois.nic.ch',
  parse(domain, reply) {
    // The registry explicitly disallows relying on human-readable strings.
    const codes = [...reply.matchAll(/^(-?\d+)[ \t]*:/gmu)];
    switch (codes.length === 1 && codes[0].index === 0 && codes[0][1]) {
      case '1': return signal(domain, 'available');
      case '0': return signal(domain, 'unavailable');
      case '-1': return signal(domain, 'restricted', 'Invalid registry enquiry');
      case '-95': case '-99':
        pauseHost('whois.nic.ch', 60);
        return signal(domain, 'failed', 'Access restricted or temporarily unavailable');
      default: return signal(domain, 'failed');
    }
  },
});

const norway = statusService({
  id: 'norid-das', name: 'Norid DAS', upstream: 'norid', roots: ['no'],
  host: 'finger.norid.no', port: 79, limits: [{ count: 240, seconds: 60 }, { count: 8000, seconds: 86400 }],
  parse(domain, reply) {
    if (/^This domain can currently not be registered \(\d+\)$/u.test(reply)) return signal(domain, 'restricted');
    const parts = reply.match(/^(\S+)(?: \(([^()]+)\))? is (available|delegated|not valid) \(\d+\)$/u);
    if (!parts || !matches(parts[1], domain) || (parts[2] && !matches(parts[2], domain))) return signal(domain, 'failed');
    if (parts[3] === 'delegated') return signal(domain, 'registered');
    if (parts[3] === 'not valid') return signal(domain, 'unsupported');
    // Norid v10e1 §3.4.1 expressly limits M1 to a negative registration finding.
    return signal(domain, 'unknown', 'No registration detected. Norid DAS performs only limited policy checks.');
  },
});

const denmark = defineProvider({
  id: 'punktum-das', name: 'Punktum dk DAS', upstream: 'punktum', batchSize: 1,
  credentials: ['PUNKTUM_DAS_USER', 'PUNKTUM_DAS_PASSWORD'],
  notes: ['Dedicated registrar DAS account. Keep lookup volume proportional to business use.'],
  async check([domain]) {
    if (!domain.endsWith('.dk')) return [signal(domain, 'unsupported')];
    const auth = Buffer.from(process.env.PUNKTUM_DAS_USER + ':' + process.env.PUNKTUM_DAS_PASSWORD).toString('base64');
    // Punktum rejects A-labels. Send the UTF-8 domain as one escaped path segment.
    const data = await json('https://das.dk-hostmaster.dk/domain/is_available/' +
      encodeURIComponent(domainToUnicode(domain)), {
      headers: { Authorization: 'Basic ' + auth, Accept: 'application/json; charset=utf-8' },
    });
    if (data?.status !== 200 || data.message !== 'OK' || !matches(data.domain, domain)) return [signal(domain, 'failed')];
    switch (data.domain_status) {
      case 'available': return [signal(domain, 'available')];
      case 'unavailable': return [signal(domain, 'unavailable')];
      case 'available-on-waiting-list': return [signal(domain, 'restricted', 'Waiting-list applicant only')];
      case 'enqueued': return [signal(domain, 'unavailable', 'An application is pending')];
      default: return [signal(domain, 'failed')];
    }
  },
});

const iceland = defineProvider({
  id: 'isnic-dac', name: 'ISNIC DAC', upstream: 'isnic', batchSize: 1, credentials: [],
  notes: ['Public .is availability extension. Only an explicit DAC availability response is affirmative.'],
  rateLimits: [{ units: 'requests', limit: 7200, windowMs: 30 * 60_000 }],
  async check([domain]) {
    if (!domain.endsWith('.is')) return [signal(domain, 'unsupported')];
    const response = await request('https://rdap.isnic.is/rdap/dac/' + encodeURIComponent(domain),
      { headers: { Accept: 'application/rdap+json, application/json' } }, [404]);
    const data = await readPayload(response);
    // /dac/ has its own contract. A 404 on /domain/, or even a bare 404 on
    // /dac/, is never affirmative. Insist on the documented JSON assertion.
    if (response.status === 404 && data?.errorCode === 404 && Array.isArray(data.description) &&
        data.description.length === 1 && data.description[0] === 'available' &&
        !data.status && !data.objectClassName && (!data.ldhName || matches(data.ldhName, domain))) {
      return [signal(domain, 'available', 'ISNIC DAC explicitly reported available')];
    }
    if (response.status === 200 && data?.objectClassName === 'domain' && matches(data.ldhName, domain) &&
        Array.isArray(data.rdapConformance) && data.rdapConformance.includes('isnic_dac_0')) {
      return [signal(domain, 'unavailable', 'ISNIC DAC indicates an existing, pending or invalid name')];
    }
    return [signal(domain, 'failed')];
  },
});

// These registries publish a service URL outside the IANA DNS bootstrap.
// Do not guess an RDAP host from an arbitrary suffix.
const czechia = defineProvider({
  id: 'cznic-rdap', name: 'CZ.NIC RDAP', upstream: 'cznic', credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false,
  async check([domain]) {
    if (!domain.endsWith('.cz')) return [result(domain, 'unsupported', 'rdap', 'Only .cz is supported')];
    const rows = await lookupRdap(domain, new URL('https://rdap.nic.cz/'));
    return rows.map(row => ({ ...row, upstream: 'cznic' }));
  },
});

const switchRdap = defineProvider({
  id: 'switch-rdap', name: 'SWITCH RDAP', upstream: 'switch', credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false,
  notes: ['Status-only HTTPS alternative. A not-found response does not establish availability.'],
  async check([domain]) {
    if (!/\.(ch|li)$/u.test(domain)) return [result(domain, 'unsupported', 'rdap', 'Only .ch and .li are supported')];
    const response = await request('https://rdap.nic.ch/domain/' + encodeURIComponent(domain),
      { method: 'HEAD' }, [404]);
    if (response.status === 404) return [result(domain, 'unknown', 'rdap', 'No registration object found')];
    if (response.status !== 200) return [result(domain, 'failed', 'rdap', 'Unexpected status response')];
    return [result(domain, 'unavailable', 'rdap', 'SWITCH reports registered or otherwise unavailable')];
  },
});

const naskRdap = defineProvider({
  id: 'nask-rdap', name: 'NASK RDAP', upstream: 'nask', credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false,
  async check([domain]) {
    if (!domain.endsWith('.pl')) return [result(domain, 'unsupported', 'rdap', 'Only .pl is supported')];
    const response = await request('https://rdap.dns.pl/domain/' + encodeURIComponent(domain),
      { headers: { Accept: 'application/rdap+json, application/json' } }, [404]);
    const data = await readPayload(response);
    if (response.status === 404 && data?.errorCode === 404) {
      return [result(domain, 'unknown', 'rdap', 'No matching registration object')];
    }
    if (response.status === 200 && data?.objectClassName === 'domain' && matches(data.ldhName, domain) &&
        Array.isArray(data.rdapConformance) && data.rdapConformance.includes('nask0')) {
      switch (data.nask0_state) {
        case 'registered': return [result(domain, 'registered', 'rdap', 'NASK registration found')];
        case 'reserved': return [result(domain, 'reserved', 'rdap', 'Reserved at NASK')];
        case 'expired': case 'blocked': case 'delete blocked': case 'book blocked':
          return [result(domain, 'unavailable', 'rdap', 'Expired or blocked in the .pl registry')];
      }
    }
    return [result(domain, 'failed', 'rdap', 'Unexpected NASK RDAP response')];
  },
});

// Public drop lists contain candidates, never evidence of a successful drop or a sale.
// Search locally. No user-provided text or domain goes to a feed endpoint.
const feeds = new TtlCache<string[]>(30 * 60_000, 4);

function candidates(names: string[], tlds: string[], query: string, limit: number): string[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
  const found = new Set<string>();
  if (!words.length) return [];
  for (const name of names) {
    try {
      const domain = normalizeDomain(name);
      const { sld, tld } = splitDomain(domain);
      if (tlds.includes(tld) && words.every(word => domainToUnicode(sld).includes(word))) found.add(domain);
      if (found.size >= limit) break;
    } catch { /* Dates, comments and invalid rows are not candidates. */ }
  }
  return [...found];
}

async function released(url: string, tlds: string[], query: string, limit: number): Promise<string[]> {
  const names = await feeds.getOrLoad(url, async () => {
    const body = await text(url);
    if (/^\s*</u.test(body)) throw new ProviderError('Unexpected release feed');
    const entries: string[] = [];
    for (const line of body.matchAll(/[^\n\r]+/gu)) {
      const row = line[0].trim();
      if (row.startsWith('#') || row.length > 1024) continue;
      const name = row.split(/[\s;,]+/u).find(token => /[\p{L}\d-]\.\p{L}+$/u.test(token));
      if (name) entries.push(name);
      if (entries.length === 50_000) break;
    }
    if (!entries.length) throw new ProviderError('Empty release feed');
    return entries;
  });
  if (names.length === 50_000) reportPartial('Only the first 50,000 release-list names were inspected');
  return candidates(names, tlds, query, limit);
}

const poland = defineProvider({
  id: 'nask-deleted', name: 'NASK .pl deleted domains', upstream: 'nask', batchSize: 1, credentials: [],
  notes: ['Daily list of names deleted from DNS. Deletion does not imply registrability.'],
  async suggest(query, tlds, limit) {
    const supported = tlds.filter(tld => tld === 'pl' || tld.endsWith('.pl'));
    return supported.length ? released('https://www.dns.pl/deleted_domains.txt', supported, query, limit) : [];
  },
});

const adcelero = defineProvider({
  id: 'adcelero', name: 'Adcelero Perełki', upstream: 'nask', batchSize: 1, credentials: [],
  notes: ['Scored subset of the daily NASK list. Names may still be in quarantine.'],
  async suggest(query, tlds, limit) {
    const supported = tlds.filter(tld => tld === 'pl' || tld.endsWith('.pl'));
    if (!supported.length) return [];
    const url = 'https://adcelero.pl/api/perelki?category=all';
    const names = await feeds.getOrLoad(url, async () => {
      const body = await json(url, { headers: { Accept: 'application/json' } });
      if (body?.success !== true || !Array.isArray(body.domains) || body.domains.length > 200 ||
          !body.domains.every((entry: { domain?: unknown }) => typeof entry?.domain === 'string')) {
        throw new ProviderError('Unexpected Adcelero response');
      }
      return body.domains.map((entry: { domain: string }) => entry.domain);
    });
    return candidates(names, supported, query, limit);
  },
});

const sweden = defineProvider({
  id: 'internetstiftelsen', name: 'Internetstiftelsen Free and release lists', upstream: 'internetstiftelsen',
  batchSize: 1, credentials: [], bulk: false, explicitOnly: true,
  notes: ['Explicit selection sends exact .se and .nu names over plaintext HTTP. Release lists are indicative only.'],
  rateLimits: [{ units: 'requests', limit: 34, windowMs: 1000 }],
  async check([domain]) {
    const root = domain.split('.').at(-1);
    if (root !== 'se' && root !== 'nu') return [signal(domain, 'unsupported')];
    const reply = await text('http://free.iis.' + root + '/free?q=' + encodeURIComponent(domain));
    const answer = reply.trim().match(/^(free|occupied)(?:[ \t]+(\S+))?$/u);
    if (!answer || (answer[2] && !matches(answer[2], domain))) return [signal(domain, 'failed')];
    return [signal(domain, answer[1] === 'free' ? 'available' : 'registered')];
  },
  async suggest(query, tlds, limit) {
    const names: string[] = [];
    for (const root of ['se', 'nu']) {
      const supported = tlds.filter(tld => tld === root || tld.endsWith('.' + root));
      if (!supported.length) continue;
      const file = root === 'se' ? 'bardate_domains.txt' : 'bardate_domains_nu.txt';
      names.push(...await released('https://data.internetstiftelsen.se/' + file, supported, query, limit - names.length));
      if (names.length >= limit) break;
    }
    return names;
  },
});

export const providers: SearchProvider[] = [
  belgium, italy, lithuania, luxembourg, switzerland, norway, denmark, iceland, poland, adcelero, sweden,
  czechia, switchRdap, naskRdap, luxembourgWhois, italyEpp,
  // .lu uses port 1702 for TLS with four-byte framing without ALPN.
  epp({ id: 'dns-lu', name: 'DNS Luxembourg', suffixes: ['lu'], host: 'epp.dns.lu', port: 1702 }),
  epp({ id: 'sk-nic', name: 'SK-NIC', suffixes: ['sk'], host: 'epp.sk-nic.sk' }),
];
