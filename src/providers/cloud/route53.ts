import {
  CheckDomainAvailabilityCommand, GetDomainPricesCommand, GetDomainSuggestionsCommand,
  ListPricesCommand, Route53DomainsClient, UnsupportedTLD, type DomainPrice,
} from '@aws-sdk/client-route-53-domains';
import { generateBaseNames, normalizeDomain, splitDomain } from '../../domain-utils.js';
import { readText, reportPartial, request } from '../../http.js';
import type { AvailabilityStatus, Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

const endpoint = 'https://route53domains.us-east-1.amazonaws.com';

// The SDK signs and serializes. Keep transport inside the same timeout, rate,
// redirect, and request budgets as the other adapters. No ambient role lookup.
function client() {
  return new Route53DomainsClient({
    region: 'us-east-1', endpoint, maxAttempts: 1,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
      sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
    },
    requestHandler: {
      async handle(req: { headers: Record<string, string>; body: string }) {
        const response = await request(endpoint, {
          method: 'POST', headers: req.headers, body: req.body,
        }, [400]); // Let the SDK distinguish UnsupportedTLD from other errors.
        return { response: {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
          body: new TextEncoder().encode(await readText(response)),
        } };
      },
      updateHttpClientConfig() {},
      httpHandlerConfigs: () => ({}),
    },
  });
}

const states = new Map<string, AvailabilityStatus>([
  ['AVAILABLE', 'available'], ['AVAILABLE_RESERVED', 'reserved'], ['RESERVED', 'reserved'],
  ['UNAVAILABLE', 'unavailable'], ['UNAVAILABLE_PREMIUM', 'unavailable'],
  ['UNAVAILABLE_RESTRICTED', 'restricted'], ['INVALID_NAME_FOR_TLD', 'unsupported'],
  ['DONT_KNOW', 'unknown'], ['PENDING', 'unknown'], ['AVAILABLE_PREORDER', 'restricted'],
]);

// AWS publishes minimum periods per TLD. Don't assume one year outside the
// verified set in docs/providers/cloud.json, or infer multi-year checkout fees.
const terms = new Map([['com', 1], ['net', 1], ['org', 1], ['app', 1], ['dev', 1],
  ['io', 1], ['co', 1], ['ai', 2]]);

function rates(tld: string, prices: DomainPrice): Price | undefined {
  const registration = prices.RegistrationPrice;
  const currency = registration?.Currency;
  const registrationCost = money(registration?.Price);
  if (registrationCost === undefined || !currency || !/^[A-Z]{3}$/.test(currency)) return;
  return {
    currency, registrationCost, minimumRegistrationYears: terms.get(tld),
    renewalCost: prices.RenewalPrice?.Currency === currency ? money(prices.RenewalPrice.Price) : undefined,
    transferCost: prices.TransferPrice?.Currency === currency ? money(prices.TransferPrice.Price) : undefined,
    premium: registration?.PriceType === 'REGISTRY_PREMIUM' ? true :
      registration?.PriceType === 'STANDARD' ? false : undefined,
  };
}

export const route53 = defineProvider({
  id: 'route53', name: 'Amazon Route 53 Domains', upstream: 'amazon-registrar/gandi',
  credentials: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'], optional: ['AWS_SESSION_TOKEN'],
  notes: ['Registrar varies by extension. Requires Route 53 Domains permissions in us-east-1.'],
  batchSize: 1, quotes: true,
  async suggest(query, tlds, limit) {
    const [label] = generateBaseNames(query, 1);
    if (!label || !tlds.length) return [];
    const output = await client().send(new GetDomainSuggestionsCommand({
      DomainName: normalizeDomain(`${label}.${tlds[0]}`),
      OnlyAvailable: false, OnlyStandardPrices: false, SuggestionCount: Math.min(limit, 50),
    }));
    return (output.SuggestionsList ?? []).flatMap(item =>
      typeof item?.DomainName === 'string' ? [item.DomainName] : []);
  },
  async check([domain]) {
    const aws = client();
    let check;
    try {
      check = await aws.send(new CheckDomainAvailabilityCommand({ DomainName: domain }));
    } catch (error) {
      if (error instanceof UnsupportedTLD) return [result(domain, 'unsupported', 'registry', 'Unsupported TLD')];
      throw error;
    }
    const status = states.get(check.Availability ?? '');
    if (!status) return [result(domain, 'failed', 'registry', 'Unrecognized availability')];
    if (status !== 'available') return [result(domain, status, 'registry', check.Availability!)];

    const { tld } = splitDomain(domain);
    let quote = rates(tld, { RegistrationPrice: check.Price });
    let note = 'AVAILABLE';
    try {
      // This separate permission adds renewal and transfer prices, including
      // registry premiums. A pricing failure must not erase a successful check.
      const { DomainPrice: prices } = await aws.send(new GetDomainPricesCommand({ DomainName: domain }));
      const details = prices?.Name && normalizeDomain(prices.Name) === domain ? rates(tld, prices) : undefined;
      if (!details) note += ' (no matching price details)';
      else if (quote && (details.registrationCost !== quote.registrationCost || details.currency !== quote.currency)) {
        note += ' (price changed, quote omitted)';
        quote = undefined;
      } else quote = { ...details, premium: details.premium ?? quote?.premium };
    } catch {
      note += ' (additional pricing unavailable)';
    }
    if (note !== 'AVAILABLE') reportPartial(note);
    return [result(domain, quote?.premium ? 'premium' : 'available', 'registry', note, quote)];
  },
  async estimate(tld) {
    const { Prices } = await client().send(new ListPricesCommand({ Tld: tld }));
    const entry = Prices?.find(price => price.Name?.toLowerCase().replace(/^\./, '') === tld);
    return entry ? rates(tld, entry) ?? null : null;
  },
});
