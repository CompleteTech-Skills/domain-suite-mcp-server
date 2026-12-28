import { TtlCache } from '../../cache.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import type { AvailabilityStatus, Price } from '../../types.js';

function hostingStatus(code: unknown): AvailabilityStatus {
  switch (code) {
    case 'available': return 'available';
    case 'registered':
    case 'alreadyRegistered': return 'registered';
    case 'suffixDoesNotExist': return 'unsupported';
    case 'suffixCannotBeRegistered':
    case 'nameContainsForbiddenCharacter': return 'restricted';
    case 'unknown': return 'unknown';
    default: return 'failed';
  }
}

export const hostingDe = defineProvider({
  id: 'hosting-de', name: 'hosting.de', upstream: 'hosting-de',
  credentials: ['HOSTING_DE_TOKEN'], batchSize: 10,
  async check(domains) {
    const data = await json('https://secure.hosting.de/api/domain/v1/json/domainStatus', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authToken: process.env.HOSTING_DE_TOKEN, domainNames: domains }),
    });
    if (data?.status !== 'success' || !Array.isArray(data.responses)) {
      throw new ProviderError('Invalid hosting.de status batch');
    }
    return data.responses.flatMap((entry: Record<string, unknown>) =>
      typeof entry?.domainName === 'string'
        ? [result(entry.domainName, hostingStatus(entry.status), 'registrar',
            'hosting.de domainStatus. Registry freshness unspecified.')] : []);
  },
});

function domainsZAGet(path: string) {
  return json('https://api.domains.co.za/api/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.DOMAINS_ZA_TOKEN },
  });
}

const tariff = new TtlCache<Record<string, Price>>(0);

export const domainsZA = defineProvider({
  id: 'domains-za', name: 'Domains.co.za', upstream: 'domains-za',
  credentials: ['DOMAINS_ZA_TOKEN'], batchSize: 1,
  async check([domain]) {
    const query = new URLSearchParams(splitDomain(domain));
    const row = await domainsZAGet('domain/check?' + query);
    // This endpoint documents successful checks with either return code 0 or 1.
    if (![0, 1].includes(row?.intReturnCode) || typeof row?.sld !== 'string' || typeof row?.tld !== 'string' ||
        ![true, false, 'true', 'false'].includes(row.isAvailable)) {
      throw new ProviderError('Invalid Domains.co.za response');
    }
    const available = row.isAvailable === true || row.isAvailable === 'true';
    const premium = row.isPremium === true || row.isPremium === 'true';
    return [result(row.sld + '.' + row.tld, !available ? 'unavailable' : premium ? 'premium' : 'available',
      'registrar', 'Domains.co.za domain/check. Registry freshness unspecified.')];
  },
  async estimate(tld) {
    // No username parameter: use only the operator's own account tariff.
    const rows = await tariff.getOrLoad('catalog', async () => {
      const data = await domainsZAGet('reseller/prices?format=tld');
      if (data?.intReturnCode !== 1 || !data.arrPrices || typeof data.arrPrices !== 'object') {
        throw new ProviderError('Domains.co.za pricing lookup failed');
      }
      const prices: Record<string, Price> = Object.create(null);
      for (const [suffix, row] of Object.entries(data.arrPrices as Record<string, Record<string, unknown>>)) {
        if (!row || row.optedOut !== false || typeof row.currency !== 'string' ||
            money(row.registration) === undefined) continue;
        prices[suffix] = {
          currency: row.currency, reportedAmount: money(row.registration),
          renewalCost: money(row.renewal), transferCost: money(row.transfer),
          note: 'TLD cost tariff. Billing period unspecified.',
        };
      }
      return prices;
    });
    return rows[tld] ?? null;
  },
});

export const neubox = defineProvider({
  id: 'neubox', name: 'NEUBOX', upstream: 'neubox', batchSize: 10,
  credentials: ['NEUBOX_API_KEY', 'NEUBOX_API_SECRET', 'NEUBOX_USER_EMAIL'],
  // In the worst case every name needs its own request. Count names to keep
  // that bound across both the in-process manager and CLI checkpoints.
  rateLimits: [{ units: 'domains', limit: 10, windowMs: 60_000 }],
  notes: ['Each request covers one base name and the selected suffixes. Shared limit of 10 requests per minute.'],
  async check(domains) {
    const labels = new Map<string, string[]>();
    for (const name of domains) {
      const { sld, tld } = splitDomain(name);
      if (!labels.has(sld)) labels.set(sld, []);
      labels.get(sld)!.push(tld);
    }
    const checks: CheckResult[] = [];
    for (const [sld, tlds] of labels) {
      const domain = sld + '.' + tlds[0];
      try {
        const data = await json('https://api.neubox.com/searchdomains', {
          method: 'POST',
          headers: {
            Accept: 'application/json', 'Content-Type': 'application/json',
            'neubox-api-key': process.env.NEUBOX_API_KEY!,
            'neubox-api-secret': process.env.NEUBOX_API_SECRET!,
            'neubox-user-email': Buffer.from(process.env.NEUBOX_USER_EMAIL!).toString('base64'),
          },
          body: JSON.stringify({ domain, tlds }),
        });
        const row = data?.response;
        if (data?.result !== 'success' || normalizeDomain(row?.search) !== domain ||
            !Array.isArray(row.available) || !Array.isArray(row.unavailable)) {
          throw new ProviderError('Invalid NEUBOX result');
        }
        for (const tld of tlds) {
          const yes = row.available.includes(tld);
          const no = row.unavailable.includes(tld);
          if (!yes && !no) continue; // The shared matcher records omissions.
          checks.push(result(sld + '.' + tld, yes && no ? 'failed' : yes ? 'available' : 'unavailable',
            'registrar', yes && no ? 'Contradictory suffix statuses' : 'NEUBOX search. Registry freshness unspecified.'));
        }
      } catch (error) {
        if (error instanceof ProviderError && error.httpStatus === 429) throw error;
        reportPartial('NEUBOX label lookup failed');
      }
    }
    return checks;
  },
});
