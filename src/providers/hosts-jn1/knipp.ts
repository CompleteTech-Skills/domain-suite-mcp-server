import { randomUUID } from 'node:crypto';
import { normalizeDomain } from '../../domain-utils.js';
import { ProviderError, text } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, result, type CheckResult } from '../base.js';

// DRS Payload Specification 2.0. Never interpret free-form reasons or include
// response text in diagnostics. Error packets can echo credentials.
type Fields = Map<string, string>;
function payload(raw: string, transaction: string) {
  const fields: Fields = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const field = /^([a-z0-9.-]+):\s*(.*)$/.exec(line);
    if (!field || fields.has(field[1])) throw new Error('Invalid Knipp payload');
    fields.set(field[1], field[2].trim());
  }
  if (fields.get('response.type') !== 'domain.check' || fields.get('payload.version') !== '2.0' ||
      fields.get('transaction.id') !== transaction || fields.get('result.code') !== '10000' ||
      [...fields.keys()].some(key => /^result\.\d+\.code$/.test(key))) {
    throw new Error('Knipp check failed');
  }
  return fields;
}

// Multiple charges may be mandatory (e.g. application plus create fees).
// Preserve decimals during summation. Drop pricing if any part is ambiguous.
function price(fields: Fields, prefix: string): Price | undefined {
  const amounts = new Map<string, bigint>();
  let currency: string | undefined;
  for (const [key, value] of fields) {
    if (!key.startsWith(prefix)) continue;
    const part = /^(create|renew|transfer)\.price\.[1-9]\d*\.(amount|currency)$/.exec(key.slice(prefix.length));
    if (!part) continue;
    if (part[2] === 'currency') {
      if (!fields.has(key.slice(0, -8) + 'amount')) return;
      continue;
    }
    const code = fields.get(key.slice(0, -6) + 'currency');
    const number = /^(\d{1,9})(?:\.(\d{1,8}))?$/.exec(value);
    if (!number || !code || !/^[A-Z]{3}$/.test(code) || (currency && code !== currency)) return;
    currency = code;
    const total = (amounts.get(part[1]) ?? 0n) + BigInt(number[1] + (number[2] ?? '').padEnd(8, '0'));
    if (total > Number.MAX_SAFE_INTEGER) return;
    amounts.set(part[1], total);
  }
  if (!currency) return;
  const amount = (action: string) => amounts.has(action) ? Number(amounts.get(action)) / 1e8 : undefined;
  const standard = fields.get(prefix + 'create.price.standard');
  return {
    currency, registrationCost: amount('create'), renewalCost: amount('renew'), transferCost: amount('transfer'),
    minimumRegistrationYears: 1, premium: standard === 'true' ? false : undefined,
    note: standard === 'false' ? 'Non-standard charges. Premium or discount unspecified.' : undefined,
  };
}

async function checkRegistry(tld: string, domains: string[]): Promise<CheckResult[]> {
  const { KNIPP_CUSTOMER_ID: customer, KNIPP_PERSON_ID: person, KNIPP_ATP: password, KNIPP_IDN_LANGUAGE: language } = process.env;
  if (!customer || !person || !password || !/^\d+$/.test(customer) || !/^\d+$/.test(person) ||
      (language && !/^[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(language))) {
    throw new Error('Invalid Knipp setup');
  }
  const transaction = randomUUID();
  const lines = [
    'request.type: domain.check', 'payload.version: 2.0', 'customer.id: ' + customer,
    'person.id: ' + person, 'request.feedback: false', 'transaction.id: ' + transaction,
    'registry.id: .' + tld, 'period.value: 1', 'period.unit: y',
  ];
  domains.forEach((name, i) => {
    const key = 'domain.' + (i + 1) + '.name';
    lines.push(key + ': ' + name);
    if (language && name.includes('xn--')) lines.push(key + '.language: ' + language);
  });
  const raw = await text('https://drs-api.knipp.de/request', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams({ request: lines.join('\r\n') + '\r\n', 'customer-id': customer, atp: password }),
  });
  const fields = payload(raw, transaction);
  const rows: CheckResult[] = [];
  for (const [key, name] of fields) {
    const match = /^(domain\.[1-9]\d*\.)name$/.exec(key);
    if (!match) continue;
    let domain: string;
    try { domain = normalizeDomain(name); } catch { continue; }
    if (!domains.includes(domain)) continue;
    const prefix = match[1];
    const available = fields.get(prefix + 'available');
    if (available === 'false') rows.push(result(domain, 'unavailable', 'registry', 'Knipp DRS reported unavailable'));
    else if (available !== 'true') rows.push(result(domain, 'failed', 'registry', 'Missing Knipp availability flag'));
    else if (fields.get(prefix + 'claim.exists') === 'true' ||
        [...fields.keys()].some(field => field.startsWith(prefix + 'phase.'))) {
      rows.push(result(domain, 'restricted', 'registry', 'Review registry claims or launch phase rules'));
    } else {
      rows.push(result(domain, 'available', 'registry', 'Knipp DRS availability check', price(fields, prefix)));
    }
  }
  return rows;
}

export const knipp = defineProvider({
  id: 'knipp', name: 'Knipp DRS', upstream: 'knipp',
  credentials: ['KNIPP_CUSTOMER_ID', 'KNIPP_PERSON_ID', 'KNIPP_ATP'], optional: ['KNIPP_IDN_LANGUAGE'],
  batchSize: 5, requestsPerDomain: 1, concurrency: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 5000, windowMs: 86_400_000 }],
  notes: ['Authorized DRS clients. Verify registry quotas. Some IDNs require an RFC 1766 language tag.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const tld = domain.slice(domain.lastIndexOf('.') + 1);
      const names = groups.get(tld) ?? [];
      names.push(domain);
      groups.set(tld, names);
    }
    const rows: CheckResult[] = [];
    for (const [tld, names] of groups) {
      try { rows.push(...await checkRegistry(tld, names)); }
      catch (error) {
        if (groups.size === 1 || (error instanceof ProviderError && error.retryable)) throw error;
        rows.push(...names.map(name => result(name, 'failed', 'registry', 'Knipp registry group failed')));
      }
    }
    return rows;
  },
});
