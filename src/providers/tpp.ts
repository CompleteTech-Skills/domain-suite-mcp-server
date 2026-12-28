import { z } from 'zod';
import { generateBaseNames, normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, ProviderError, readText, request } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';

const base = 'https://api.tppwholesale.com.au';
const fail = () => new ProviderError('Invalid TPP Wholesale response');

// The JWT is IP-bound. Keep it local to the read and never reuse it for
// another reseller, another operator session or another origin.
async function tppRead(path: string, domainList?: string[]): Promise<unknown> {
  const response = await request(base + '/jwt/auth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: process.env.TPP_API_KEY, secretKey: process.env.TPP_SECRET_KEY }),
  }, [], { retry: false });
  const token = (await readText(response)).trim();
  if (token.length > 8192 || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(token)) throw fail();
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  if (!domainList) return json(base + path, { headers });
  return json(base + path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ domainList }),
  });
}

// TPP REST OpenAPI 1.0.8 returns an array and premiumDomain. The marketing
// quick-start shows a different envelope and should fail closed.
const price = z.object({
  defaultCurrency: z.string(), billingPeriod: z.string(), renewalFrequency: z.number().int().positive(),
  tld: z.string().nullish(), wholesalePrice: z.number().nullish(), wholesaleSetupFee: z.number().nullish(),
  retailPrice: z.number().nullish(), retailSetupFee: z.number().nullish(), discount: z.number().nullish(),
});
const check = z.array(z.object({
  domainName: z.string(), available: z.boolean(), premiumDomain: z.boolean(),
  resellerPrices: z.array(z.unknown()).nullish(),
})).length(1);
const ideas = z.array(z.object({
  status: z.literal('success'),
  message: z.object({ suggested: z.array(z.object({ domainName: z.string(), tld: z.string() })).nullish() }),
})).min(1);

const tpp = defineProvider({
  id: 'tpp', name: 'TPP Wholesale', upstream: 'tpp',
  credentials: ['TPP_API_KEY', 'TPP_SECRET_KEY'], batchSize: 1, requestsPerBatch: 2, estimates: true,
  metered: true, concurrency: 1,
  notes: ['IP-bound reseller token. The multisearch operation produces suggestions only.',
    'A single unambiguous reseller catalogue price is shown as an estimate. Product role and term minimum are unknown.'],
  async check([domain]) {
    const parsed = check.safeParse(await tppRead('/domains/' + encodeURIComponent(domain) + '/check-availability'));
    if (!parsed.success || normalizeDomain(parsed.data[0].domainName) !== domain) throw fail();
    const row = parsed.data[0];
    if (row.premiumDomain) {
      if (row.available) throw fail();
      return [result(domain, 'restricted', 'registry', 'Premium domain unavailable through this reseller API.')];
    }
    if (!row.available) return [result(domain, 'unavailable', 'registry', 'Registry check returned unavailable.')];
    const tld = splitDomain(domain).tld;
    const prices = (row.resellerPrices ?? []).flatMap(value => {
      const parsed = price.safeParse(value);
      if (!parsed.success) return [];
      const p = parsed.data;
      if (p.tld && p.tld.toLowerCase().replace(/^\./, '') !== tld) return [];
      const wholesale = p.wholesalePrice != null;
      const amount = money(wholesale ? p.wholesalePrice : p.retailPrice);
      if (amount === undefined || p.billingPeriod !== 'Y') return [];
      const discount = money(p.discount);
      return [{
        currency: p.defaultCurrency, reportedAmount: amount, premium: false,
        mandatoryFees: money(wholesale ? p.wholesaleSetupFee : p.retailSetupFee), feesIncluded: false,
        promotion: discount ? 'Discount field ' + discount + ' (units unknown, not applied)' : undefined,
        note: (wholesale ? 'Wholesale' : 'Retail') + ' catalogue entry for ' + p.renewalFrequency +
          ' year(s). Product role and minimum term unknown.',
      }];
    });
    return [result(domain, 'available', 'registry', 'TPP registry availability check.',
      prices.length === 1 ? prices[0] : undefined)];
  },
  async suggest(query, tlds, limit) {
    const [label] = generateBaseNames(query, 1);
    if (!label || !tlds.length) return [];
    const seeds = tlds.slice(0, Math.min(limit, 3)).map(tld => normalizeDomain(label + '.' + tld));
    const parsed = ideas.safeParse(await tppRead('/domains/multisearch', seeds));
    if (!parsed.success) throw fail();
    return parsed.data.flatMap(row => row.message.suggested ?? []).flatMap(item => {
      const suffix = item.tld.replace(/^\./, '').toLowerCase();
      if (!tlds.includes(suffix)) return [];
      const name = item.domainName.includes('.') ? item.domainName : item.domainName + '.' + suffix;
      try {
        return splitDomain(name).tld === suffix ? [normalizeDomain(name)] : [];
      } catch { return []; }
    });
  },
});

const legacyRoot = 'https://theconsole.tppwholesale.com.au/api/';
const legacy = defineProvider({
  id: 'tpp-legacy', name: 'TPP Wholesale legacy HTTP', upstream: 'tpp',
  credentials: ['TPP_ACCOUNT_NO', 'TPP_USER_ID', 'TPP_PASSWORD'], batchSize: 10,
  concurrency: 1, requestsPerBatch: 2, metered: true,
  notes: ['For authorized legacy accounts only. Native Domain parameters capped locally at ten.'],
  async check(domains) {
    const response = await request(legacyRoot + 'auth.pl', {
      method: 'POST', body: new URLSearchParams({
        AccountNo: process.env.TPP_ACCOUNT_NO!, UserId: process.env.TPP_USER_ID!, Password: process.env.TPP_PASSWORD!,
      }),
    }, [], { retry: false });
    const session = /^OK:\s*([^\s]{1,2048})$/.exec((await readText(response)).trim());
    if (!session) throw fail();
    const body = new URLSearchParams({
      SessionID: session[1], Type: 'Domains', Object: 'Domain', Action: 'Availability',
    });
    for (const domain of domains) body.append('Domain', domain);
    const data = await readText(await request(legacyRoot + 'query.pl', { method: 'POST', body }));
    return data.trim().split(/\r?\n/).map(line => {
      const match = /^([^\s:]+):\s*(OK|ERR):\s*(.*)$/.exec(line.trim());
      if (!match) throw fail();
      const [, domain, status, details] = match;
      if (status === 'ERR') {
        const code = /^(\d{3})(?:,|$)/.exec(details)?.[1];
        if (code === '309') return result(domain, 'unsupported', 'registrar', 'Unsupported TLD.');
        if (code === '304') return result(domain, 'unavailable', 'registry', 'Unavailable or pending order.');
        return result(domain, 'failed', 'registry', 'TPP could not complete the check.');
      }
      const terms = /^Minimum=(-?\d+)&Maximum=(-?\d+)$/.exec(details);
      if (!terms) throw fail();
      const min = Number(terms[1]), max = Number(terms[2]);
      if (min === -1 || max === -1) return result(domain, 'restricted', 'registrar', 'Reseller TLD pricing disabled.');
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min <= 0 || min > max) throw fail();
      return result(domain, 'available', 'registry', 'Available for ' + min + ' to ' + max + ' years.');
    });
  },
});

export const providers: SearchProvider[] = [tpp, legacy];
