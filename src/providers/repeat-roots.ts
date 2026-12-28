import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from './base.js';
import { queryTcp } from './eu-registry/tcp.js';
import { uganda } from './repeat-roots/uganda.js';

// TCI publishes separate RFC 3912 contracts for the public and registrar services.
// Return only the domain state. Discard contact details and registrar records.
function parseTci(domain: string, body: string, su: boolean): CheckResult {
  const invalid = () => result(domain, 'failed', 'whois', 'Invalid or ambiguous TCI response');
  const names = [...body.matchAll(/^domain:[ \t]*(.*)$/gimu)];
  const states = [...body.matchAll(/^state:[ \t]*(.*)$/gimu)];
  const blocked = su ? /^stop-list:\s*Domain can not be registered\s*$/imu
    : /^blocking:\s*Domain can not be registered\s*$/imu;
  const absent = /^(?:%[ \t]*)?No entries found for the selected source\(s\)\.?[ \t]*$/imu.test(body);
  if (blocked.test(body) || absent) {
    if (names.length || states.length || (blocked.test(body) && absent)) return invalid();
    return absent
      ? result(domain, 'unknown', 'whois', 'No matching record. Availability is unconfirmed.')
      : result(domain, 'restricted', 'whois', 'TCI registration stop list');
  }
  if (names.length !== 1 || states.length !== 1) return invalid();
  try {
    if (normalizeDomain(names[0][1]) !== domain) return invalid();
  } catch { return invalid(); }
  const flags = states[0][1].split(',').map(flag => flag.trim());
  if (!flags.every(flag => ['REGISTERED', 'DELEGATED', 'NOT DELEGATED', 'VERIFIED', 'UNVERIFIED',
    'pendingDelete'].includes(flag))) return invalid();
  if (flags.includes('pendingDelete')) {
    return result(domain, 'unavailable', 'whois', 'TCI reports pending deletion');
  }
  return flags.includes('REGISTERED')
    ? result(domain, 'registered', 'whois', 'TCI reports a registered domain')
    : invalid();
}

const tci = [false, true].map(su => defineProvider({
  id: su ? 'tcinet-su' : 'tcinet',
  name: su ? 'TCI .su registrar WHOIS' : 'TCI .ru and .рф WHOIS',
  upstream: 'tcinet',
  credentials: [],
  explicitOnly: true,
  bulk: false,
  metered: su,
  batchSize: 1,
  maxRequests: 1,
  rateLimits: [{ units: 'requests', limit: 1, windowMs: 60_000 }],
  notes: [
    su ? 'For authorized .su registrars only. Confirm agreement, access and quota before enabling.'
      : 'Accept TCI public WHOIS terms before enabling.',
    'Plaintext TCP. One explicit domain per minute. No bulk queries or commercial redistribution.',
  ],
  async check([domain]) {
    const { tld } = splitDomain(domain);
    if (!(su ? tld === 'su' : tld === 'ru' || tld === 'xn--p1ai')) {
      return [result(domain, 'unsupported', 'whois', 'Outside this TCI service')];
    }
    const host = su ? 'whois.registry.tcinet.ru' : 'whois.tcinet.ru';
    const body = await queryTcp({ host, port: 43, query: domain });
    return [parseTci(domain, body, su)];
  },
}));

export const providers: SearchProvider[] = [...tci, uganda];
