import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ProviderError, reportPartial } from '../http.js';
import { normalizeDomain } from '../domain-utils.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { callMcp } from './mcp/client.js';

// https://github.com/AminulBD/ds/blob/main/docs/prices.md
// ds exports USD list prices. When the author converted a local price, the
// original currency and amounts live together under quoted. Never mix them.
const amount = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish();
const rates = z.object({ regular: amount, renew: amount, transfer: amount });
const offers = z.array(z.object({
  register: z.string().optional(),
  prices: rates.extend({ currency: z.literal('USD').optional() }),
  quoted: rates.extend({ currency: z.string().regex(/^[A-Z]{3}$/), as_of: z.string().date().optional() }).optional(),
})).max(100);

const pricing = defineProvider({
  id: 'ds-pricing', name: 'ds pricing snapshot', upstream: 'aminulbd-ds', credentials: ['DS_PRICING_FILE'],
  batchSize: 1, concurrency: 1,
  notes: ['Pin an absolute path to an authorized ds pricing.json file up to 4 MiB. Snapshot age may be unknown.'],
  async estimate(tld) {
    const path = process.env.DS_PRICING_FILE;
    if (!path || !isAbsolute(path)) throw new ProviderError('Set an absolute path to the ds pricing snapshot');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 2 || stat.size > 4 * 1024 * 1024) throw new ProviderError('Invalid ds pricing snapshot');
      const raw = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(raw, 0, stat.size, 0);
      if (bytesRead !== stat.size) throw new ProviderError('Incomplete ds pricing snapshot');
      const data = JSON.parse(raw.toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ProviderError('Invalid ds pricing table');
      if (!Object.hasOwn(data, tld)) return null;
      return offers.parse(data[tld]).flatMap(({ register, prices, quoted }) => {
        const row = quoted ?? prices;
        const registrationCost = money(row.regular);
        const renewalCost = money(row.renew);
        const transferCost = money(row.transfer);
        if (registrationCost == null && renewalCost == null && transferCost == null) return [];
        return [{
          currency: quoted?.currency ?? 'USD', seller: register ? normalizeDomain(register) : undefined,
          registrationCost, renewalCost, transferCost, exact: false,
          note: 'Local ds list price. Source date ' + (quoted?.as_of ?? 'unknown') + '. Fees and terms unverified.',
        }];
      });
    } finally { await file.close(); }
  },
});

// ForgeKit's Standby MCP is distinct from the hosted dataset-writing Actor run.
// No Actor start, storage, arbitrary URL, attachment or third-party MCP router.
const pin = {
  id: 'forgekit', tokenEnv: 'FORGEKIT_APIFY_TOKEN',
  url: 'https://forgekit--bulk-domain-availability-rdap-matrix.apify.actor/mcp',
};
const record = z.object({
  domain: z.string(), availability: z.enum(['available', 'registered', 'unknown']),
  checkMethod: z.string().nullish(), error: z.string().nullish(), unknownReason: z.string().nullish(),
});
function checks(data: unknown) {
  // Publisher documents row fields, not the container. Validate at tools/list
  // and accept only an array or an explicit result set of these same rows.
  const values = Array.isArray(data) ? data : z.object({ results: z.array(z.unknown()) }).parse(data).results;
  if (!values.length || values.length > 50) throw new ProviderError('Unexpected ForgeKit result count');
  return values.flatMap(value => {
    const row = record.safeParse(value);
    if (!row.success) {
      reportPartial('Invalid ForgeKit row');
      return [];
    }
    const { domain, availability, checkMethod, error, unknownReason } = row.data;
    const evidence = checkMethod === 'rdap' || checkMethod === 'rdap+dns' ? 'rdap' :
      checkMethod === 'whois' ? 'whois' : checkMethod === 'dns' ? 'dns' : 'indexed';
    if (error || unknownReason || availability === 'unknown') {
      return [result(domain, 'unknown', evidence, 'ForgeKit could not resolve this name.')];
    }
    return [availability === 'registered'
      ? result(domain, 'registered', evidence, 'ForgeKit reports a registration indication.')
      : result(domain, 'unknown', evidence, 'An absent record cannot confirm registration availability.')];
  });
}

const forgekit = defineProvider({
  id: pin.id, name: 'ForgeKit Standby', upstream: 'rdap', batchSize: 50, credentials: [pin.tokenEnv],
  metered: true, requestsPerBatch: 8, concurrency: 1, suggestCost: true,
  notes: ['Use only for authorized checks. Standby MCP is metered. RDAP, DNS and WHOIS cannot prove availability.'],
  async check(domains) {
    return callMcp({ ...pin, tool: 'check_domain_availability' }, { domains }, checks);
  },
  async suggest(query, tlds, limit) {
    const label = query.trim().toLowerCase().replace(/\s+/g, '');
    if (!label || label.includes('.')) return [];
    let canonical: string;
    try { canonical = normalizeDomain(label + '.com').slice(0, -4); } catch { return []; }
    const suffixes = tlds.slice(0, limit);
    const allowed = new Set(suffixes.map(suffix => canonical + '.' + suffix));
    const names = await callMcp({ ...pin, tool: 'check_tld_matrix' },
      { brandNames: [canonical], tlds: suffixes }, checks);
    return names.flatMap(row => {
      if (row.status === 'registered') return [];
      try {
        const name = normalizeDomain(row.domain);
        return allowed.has(name) ? [name] : [];
      } catch { return []; }
    });
  },
});
export const providers: SearchProvider[] = [pricing, forgekit];
