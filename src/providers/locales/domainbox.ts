import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { generateBaseNames, normalizeDomain, splitDomain } from '../../domain-utils.js';
import { ProviderError, reportPartial, text } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

// Current public WSDL uses document/literal SOAP 1.2, including the repeated
// CheckDomainsResult container. Only these read methods may be dispatched.
type Action = 'CheckDomains' | 'CheckDomainAvailabilityPlus';
const namespace = 'https://live.domainbox.net/';
const writer = new XMLBuilder({ ignoreAttributes: false });
const reader = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false });

async function call(action: Action, params: Record<string, unknown>) {
  const body = writer.build({
    's:Envelope': {
      '@_xmlns:s': 'http://www.w3.org/2003/05/soap-envelope',
      's:Body': {
        [action]: {
          '@_xmlns': namespace,
          AuthenticationParameters: {
            Reseller: process.env.DOMAINBOX_RESELLER,
            Username: process.env.DOMAINBOX_USERNAME,
            Password: process.env.DOMAINBOX_PASSWORD,
          },
          CommandParameters: params,
        },
      },
    },
  });
  const raw = await text(namespace + 'DomainboxAPI.asmx', {
    method: 'POST', body,
    headers: { 'Content-Type': `application/soap+xml; charset=utf-8; action="${namespace}${action}"` },
  });
  if (raw.includes('<!') || XMLValidator.validate(raw) !== true) {
    throw new ProviderError('Invalid Domainbox XML');
  }
  const soap = reader.parse(raw)?.Envelope?.Body;
  const data = soap?.[action + 'Response']?.[action + 'Result'];
  if (soap?.Fault || !['100', '121'].includes(data?.ResultCode)) {
    throw new ProviderError('Domainbox command failed');
  }
  if (data.ResultCode === '121') reportPartial('Domainbox partial response');
  return data;
}

function list<T>(value: T | T[] | undefined): T[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function bool(raw: unknown) {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
}

async function search(query: string, tlds: string[], limit: number, resale: boolean) {
  let label: string;
  let defaultTld = 'com';
  try { ({ sld: label, tld: defaultTld } = splitDomain(query)); }
  catch { label = generateBaseNames(query, 1)[0]; }
  if (!label) return [];
  const names: { domain: string; price?: number; kind?: string; currency?: string }[] = [];
  // TLDs is a string in the WSDL. Avoid assuming a delimiter for multiple zones.
  for (const tld of tlds.length ? tlds : [defaultTld]) {
    if (names.length === limit) break;
    try {
      const data = await call('CheckDomainAvailabilityPlus', {
        DomainName: normalizeDomain(label + '.' + tld), TLDs: '.' + tld,
        Limit: limit - names.length, CheckAtRegistry: false,
        DomainCheck: { Include: false }, NameSuggestions: { Include: !resale },
        TypoSuggestions: { Include: !resale }, PrefixSuffixSuggestions: { Include: false },
        PremiumDomains: { Include: resale },
      });
      const groups = resale ? [data.PremiumDomains] : [data.NameSuggestions, data.TypoSuggestions];
      for (const group of groups) {
        if (!group) continue;
        if (group.ResultCode !== '100') {
          reportPartial('Domainbox suggestion or resale section failed');
          continue;
        }
        for (const row of list(group.Domains?.[resale ? 'PremiumDomainResult' : 'DomainAvailabilityResult'])) {
          if (names.length === limit) break;
          if (!resale && row?.ResultCode !== '100') continue;
          let domain;
          try { domain = normalizeDomain(row?.DomainName); } catch { continue; }
          if (splitDomain(domain).tld !== tld || names.some(item => item.domain === domain)) continue;
          // The premium market schema has FastTransfer and price but no currency.
          names.push(resale ? { domain, kind: 'premium resale', price: money(row.Price), currency: 'UNKNOWN' } : { domain });
        }
      }
    } catch (error) {
      if (error instanceof ProviderError && error.httpStatus === 429) throw error;
      reportPartial('Domainbox extension search failed');
    }
  }
  return names;
}

export const domainbox = defineProvider({
  id: 'domainbox', name: 'Domainbox', upstream: 'domainbox',
  credentials: ['DOMAINBOX_RESELLER', 'DOMAINBOX_USERNAME', 'DOMAINBOX_PASSWORD'],
  batchSize: 10, quotes: true,
  notes: ['SOAP 1.2 reseller checks. Price period units and resale currency are unspecified.',
    'Without an extension filter, resale queries use the supplied domain suffix or .com for keywords.'],
  async check(domains) {
    const data = await call('CheckDomains', {
      Domains: { CheckDomainParameter: domains.map(DomainName => ({ DomainName, Period: 1 })) },
      Type: 'REGISTER', Method: 'FULL',
    });
    return list(data.CheckDomainsResult?.CheckDomainResult).flatMap(row => {
      if (typeof row?.DomainName !== 'string') return [];
      const availability = bool(row.Available);
      const premium = (money(row.RegistryPremiumCost) ?? 0) > 0;
      const status = row.ResultCode !== '100' || availability === undefined ? 'failed'
        : bool(row.Definitive) !== true ? 'unknown' : !availability ? 'unavailable' : premium ? 'premium' : 'available';
      const amount = money(row.Price);
      const quote = (status === 'available' || status === 'premium') && amount !== undefined ? {
        reportedAmount: amount, currency: row.Currency ?? 'UNKNOWN',
        premium: premium ? true : undefined, mandatoryFees: money(row.EapFee),
        note: 'Domainbox FULL price for a requested period of 1. Unit and fee inclusion unspecified.',
      } : undefined;
      return [result(row.DomainName, status, 'registrar',
        'Domainbox FULL check. Registry freshness unspecified.', quote)];
    });
  },
  async suggest(query, tlds, limit) {
    return (await search(query, tlds, limit, false)).map(row => row.domain);
  },
  resale: (query, tlds, limit) => search(query, tlds, limit, true),
});
