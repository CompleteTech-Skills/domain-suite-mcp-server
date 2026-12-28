import { splitDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { post, termPrice } from './common.js';

interface OpenproviderResult {
  domain: string;
  status: string;
  is_premium?: boolean;
  claim_key?: string;
  premium?: { price?: { create?: number }; currency?: string };
  price?: { reseller?: { price?: number; currency?: string } };
}

async function openProviderRequest(path: string, body: unknown) {
  const headers = { Authorization: 'Bearer ' + process.env.OPENPROVIDER_TOKEN! };
  const response = await json('https://api.openprovider.eu/v1/domains/' + path, post(body, headers));
  if (response?.code !== 0 || response.maintenance || !Array.isArray(response.data?.results)) {
    throw new Error('Invalid Openprovider response');
  }
  return response.data.results;
}

export const openprovider = defineProvider({
  id: 'openprovider', name: 'Openprovider', upstream: 'openprovider',
  credentials: ['OPENPROVIDER_TOKEN'], optional: ['OPENPROVIDER_IDN_SCRIPT'], batchSize: 10, quotes: true,
  notes: ['Suggestions use NameStudio. Check prices have no explicit registration period.'],
  async check(domains) {
    const script = process.env.OPENPROVIDER_IDN_SCRIPT;
    const rows: OpenproviderResult[] = await openProviderRequest('check', {
      domains: domains.map(domain => {
        const { sld, tld } = splitDomain(domain);
        return { name: sld, extension: tld };
      }),
      with_price: true,
      additional_data: script && domains.some(d => d.startsWith('xn--')) ? { idn_script: script } : undefined,
    });
    return rows.map((row): CheckResult => {
      if (row?.status === 'active') return result(row.domain, 'unavailable', 'registry', 'Domain active');
      if (row?.status !== 'free') return result(row?.domain, 'failed', 'registry', 'Invalid check result');
      const premium = row.is_premium === true;
      const price = row.price?.reseller;
      const quote = premium ? termPrice(row.premium?.price?.create, row.premium?.currency, undefined, true)
        : row.is_premium === false ? termPrice(price?.price, price?.currency, undefined, false) : undefined;
      return result(row.domain, premium ? 'premium' : 'available', 'registry',
        row.claim_key ? 'Free with trademark claim' : 'Openprovider CheckDomain returned free', quote);
    });
  },
  async suggest(query, tlds, limit) {
    const rows = await openProviderRequest('suggest-name', {
      name: query, tlds, limit: Math.min(50, limit), provider: 'namestudio', sensitive: true,
    });
    return rows.map((row: { name: string }) => row?.name).filter((name: unknown) => typeof name === 'string');
  },
});
