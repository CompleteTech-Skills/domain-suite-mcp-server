import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const name = z.object({
  domain: z.string(), available: z.boolean().nullable(),
  status: z.enum(['available', 'taken', 'for_sale', 'unconfirmed', 'unchecked']),
  price: z.number().nonnegative().optional(), currency: z.string().regex(/^[a-z]{3}$/i).optional(),
});

async function search(operation: 'check' | 'find' | 'alternatives' | 'aftermarket', args: object) {
  const response = await json('https://api.namestation.com/v1/domains/' + operation, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.NAMESTATION_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  return z.object({
    ok: z.literal(true), status: z.literal('ok'),
    data: z.object({
      names: z.array(z.unknown()).max(1000),
      check: z.literal('registry_list').optional(),
      unsupported: z.array(z.string()).max(1000).default([]),
      not_checked: z.array(z.string()).max(1000).default([]),
    }),
  }).parse(response).data;
}

function parseCheck(item: unknown, indexed: boolean): CheckResult[] {
  const parsed = name.safeParse(item);
  if (!parsed.success) return [];
  const row = parsed.data;
  const evidence = indexed ? 'indexed' : 'registry';
  if (row.status === 'unchecked') return [result(row.domain, 'failed', evidence, 'Not checked by NameStation')];
  if (row.status === 'unconfirmed') return [result(row.domain, 'unknown', 'indexed', 'No conclusive registry result')];
  if (row.available !== (row.status === 'available')) {
    return [result(row.domain, 'failed', evidence, 'Inconsistent NameStation result')];
  }
  return [result(row.domain, row.available ? indexed ? 'unknown' : 'available' : 'registered', evidence,
    (indexed ? 'NameStation registry list: ' : 'NameStation live registry check: ') + row.status)];
}

export const nameStation = defineProvider({
  id: 'namestation', name: 'NameStation', upstream: 'namestation',
  credentials: ['NAMESTATION_API_KEY'], metered: true,
  // The integration guide still lists 50 for some suffixes. Stay within both
  // that constraint and the higher OpenAPI ceiling, including for CLI queues.
  batchSize: 50, maxRequests: 2,
  notes: ['Charges the API balance. At most two requests per tool. One extension per aftermarket search.'],
  async check(domains) {
    const sent = domains.filter(domain => domain.length <= 140);
    const checks = domains.filter(domain => domain.length > 140).map(domain =>
      result(domain, 'unsupported', 'registrar', 'Name exceeds the NameStation input limit'));
    if (!sent.length) return checks;
    const data = await search('check', { domains: sent, include_for_sale: false });
    return [
      ...checks, ...data.names.flatMap(row => parseCheck(row, data.check === 'registry_list')),
      ...data.unsupported.map(domain => result(domain, 'unsupported', 'registrar', 'Extension not checked')),
      ...data.not_checked.map(domain => result(domain, 'failed', 'registrar', 'Check timed out or exceeded quota')),
    ];
  },
  async suggest(query, tlds, limit) {
    const extensions = tlds.map(tld => '.' + tld).filter(tld => tld.length <= 25).slice(0, 8);
    if (!extensions.length) throw new ProviderError('No supported NameStation extension length');
    let domain: string | undefined;
    if (query.length <= 140 && query.includes('.')) {
      try { domain = normalizeDomain(query); } catch { /* treat the input as a brief */ }
    }
    const data = domain
      ? await search('alternatives', { domain, extension: extensions[0], count: Math.min(limit, 30) })
      : await search('find', { description: query, extensions, count: Math.min(limit, 50) });
    return data.names.flatMap(item => {
      const parsed = name.safeParse(item);
      return parsed.success && parsed.data.status === 'available' && parsed.data.available ? [parsed.data.domain] : [];
    });
  },
  async resale(query, tlds, limit) {
    if (query.length < 2 || query.length > 40) throw new ProviderError('NameStation accepts a 2–40 character keyword');
    if (tlds.length > 1) reportPartial('NameStation searches only the first requested extension');
    const extension = '.' + (tlds[0] ?? 'com');
    if (extension.length > 25) throw new ProviderError('Extension exceeds the NameStation input limit');
    const data = await search('aftermarket', { keyword: query, extension, count: Math.min(limit, 50) });
    return data.names.flatMap(item => {
      const parsed = name.safeParse(item);
      if (!parsed.success || parsed.data.status !== 'for_sale' || parsed.data.available !== false) return [];
      const { domain, price, currency } = parsed.data;
      return [{ domain, price, currency, kind: 'aftermarket', upstream: 'Sedo or GoDaddy' }];
    });
  },
});
