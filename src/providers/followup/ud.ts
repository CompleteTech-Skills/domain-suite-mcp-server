import { normalizeDomain } from '../../domain-utils.js';
import { ProviderError, text } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

type Row = Map<string, string>;

// Reference Manual 3.0 §§1.3 and 2.3.2.2. The property index belongs to
// the response row. DOMAIN, not the submitted domainN, identifies that row.
async function lookup(domains: string[]) {
  const body = new URLSearchParams({
    s_login: process.env.UD_RESELLING_LOGIN!, s_pw: process.env.UD_RESELLING_PASSWORD!, command: 'CheckDomains',
  });
  domains.forEach((domain, index) => body.set('domain' + index, domain));
  const payload = await text('https://api.domainreselling.de/api/call.cgi', { method: 'POST', body });
  const lines = payload.trim().split(/\r?\n/).map(line => line.trim());
  if (lines.shift()?.toUpperCase() !== '[RESPONSE]' || lines.pop()?.toUpperCase() !== 'EOF') {
    throw new Error('Truncated reseller response');
  }
  const codes = lines.flatMap(line => /^code\s*=\s*(\d+)$/i.exec(line)?.[1] ?? []);
  if (codes.length !== 1 || codes[0] !== '200') {
    if (codes[0] === '421') throw new ProviderError('Check service unavailable', undefined, 60, true);
    throw new Error('Reseller check failed');
  }
  const rows = new Map<number, Row>();
  for (const line of lines) {
    const match = /^property\[([^\]]+)\]\[(\d{1,2})\]\s*=\s*(.*)$/i.exec(line);
    if (!match) continue;
    const index = Number(match[2]);
    if (index >= 32) throw new Error('Invalid batch index');
    const row = rows.get(index) ?? new Map<string, string>();
    const key = match[1].toUpperCase().replaceAll(' ', '');
    if (row.has(key)) throw new Error('Duplicate check property');
    row.set(key, match[3]);
    rows.set(index, row);
  }
  return Array.from(rows.values());
}

function classify(row: Row) {
  const domain = row.get('DOMAIN') ?? '';
  const code = row.get('DOMAINCHECK')?.split(/\s+/)[0];
  if (code !== '210' && code !== '211') return result(domain, 'failed', 'registrar', 'Inconclusive check code.');
  if (row.get('RESERVED') === '1') return result(domain, 'reserved', 'registry', 'Reserved by the registry.');
  if (row.get('GRANDFATHERED') === '1' || row.get('TRADEMARKCLAIM') === '1') {
    return result(domain, 'restricted', 'registrar', 'Claim or prior entitlement applies.');
  }
  if (code === '211') return result(domain, 'unavailable', 'registrar', 'Unavailable for new registration.');
  if (row.get('AFTERMARKET') === '1') return result(domain, 'failed', 'registrar', 'Mixed resale and availability.');
  const premium = row.get('PREMIUM') === '1';
  if (premium && row.get('PREMIUMELIGIBLE') === '0') {
    return result(domain, 'restricted', 'registrar', 'Account cannot register premium names.');
  }
  const price = money(row.get('PRICE'));
  const currency = row.get('CURRENCY') || 'UNKNOWN';
  return result(domain, premium ? 'premium' : 'available', 'registry', 'Real-time reseller availability check.',
    price === undefined ? undefined : {
      currency, premium, reportedAmount: price, note: 'Net price includes any early access charge. Term unspecified.',
      renewalTermCost: row.get('RENEWALCURRENCY') === currency ? money(row.get('RENEWALPRICE')) : undefined,
      mandatoryFees: row.get('PREAPCURRENCY') === currency ? money(row.get('PREAP')) : undefined,
      feesIncluded: true,
    });
}

export const udReselling = defineProvider({
  id: 'ud-reselling', name: 'united-domains reselling', upstream: 'ud-reselling',
  credentials: ['UD_RESELLING_LOGIN', 'UD_RESELLING_PASSWORD'], batchSize: 32, quotes: true,
  // Limit conservative steady-state use below the 300-point account ceiling.
  rateLimits: [{ units: 'domains', limit: 40, windowMs: 60_000 }], concurrency: 1,
  notes: ['Shared penalty-point account. Use exact names for third-party resale checks.'],
  async check(domains) {
    return (await lookup(domains)).map(classify);
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const rows = await lookup([domain]);
    const row = rows[0];
    if (rows.length !== 1 || normalizeDomain(row.get('DOMAIN') ?? '') !== domain ||
        !/^211(?:\s|$)/.test(row.get('DOMAINCHECK') ?? '') || row.get('AFTERMARKET') !== '1') return [];
    const currency = row.get('AFTERMARKETCURRENCY') ?? '';
    const upstream = row.get('BUYTHROUGH')?.toLowerCase() === 'sedo' ? 'sedo' : 'ud-reselling';
    return [{
      domain, upstream, kind: row.get('AFTERMARKETTYPE') === 'make_offer' ? 'make offer' : 'aftermarket',
      price: money(row.get('AFTERMARKETPRICE')), currency: /^[A-Z]{3}$/.test(currency) ? currency : undefined,
    }];
  },
});
