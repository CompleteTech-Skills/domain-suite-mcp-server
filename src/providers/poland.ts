import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { TtlCache } from '../cache.js';
import { splitDomain } from '../domain-utils.js';
import { ProviderError, readText, reportPartial, request } from '../http.js';
import type { Price } from '../types.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';

const encode = new XMLBuilder({ ignoreAttributes: false });
const decode = new XMLParser({ removeNSPrefix: true, processEntities: false, parseTagValue: false });
const day = 86_400_000;
const checked = new TtlCache<boolean>(day);
const estimates = new TtlCache<Price | null>(day);
type Command = 'checkDomain' | 'checkDomainExtended' | 'getPrice';

// The RPC/encoded binding specifies a different namespace from the WSDL target.
const namespace = 'urn:xmethods-delayed-quotes';
async function rpc(command: Command, value: string) {
  const args = {
    login: process.env.DOMENY_TV_LOGIN!, password: process.env.DOMENY_TV_PASSWORD!,
    [command === 'getPrice' ? 'ext' : 'domain']: value,
  };
  const body = encode.build({
    's:Envelope': {
      '@_xmlns:s': 'http://schemas.xmlsoap.org/soap/envelope/',
      '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      '@_xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
      '@_xmlns:d': namespace,
      '@_s:encodingStyle': 'http://schemas.xmlsoap.org/soap/encoding/',
      's:Body': {
        ['d:' + command]: {
          args: Object.fromEntries(Object.entries(args).map(([key, item]) =>
            [key, { '@_xsi:type': 'xsd:string', '#text': item }])),
        },
      },
    },
  });
  const response = await request('https://www.domeny.tv/regapi/soap.php', {
    method: 'POST', body,
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + namespace + '#' + command + '"' },
  }, [], { retry: false });
  const xml = await readText(response);
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid SOAP response');
  const payload = decode.parse(xml)?.Envelope?.Body;
  const output = payload?.[command + 'Response']?.[command === 'getPrice' ? 'args' : 'result'];
  if (payload?.Fault !== undefined || typeof output?.result !== 'string' || !/^\d+$/.test(output.result)) {
    throw new Error('Invalid SOAP result');
  }
  return output;
}

async function estimate(tld: string): Promise<Price> {
  // Identical commands cannot be polled, including failed lookups.
  const previous = estimates.get(tld);
  if (previous === null) throw new Error('No catalog response');
  if (previous) return previous;
  estimates.set(tld, null);
  const row = await rpc('getPrice', tld);
  const registrationCost = money(row.prices?.registration);
  if (row.result !== '1000' || registrationCost === undefined ||
      (row.ext !== undefined && row.ext !== tld && row.ext !== '.' + tld)) {
    throw new Error('Invalid catalog result');
  }
  const price: Price = {
    exact: false, currency: 'PLN', registrationCost, feesIncluded: false,
    renewalCost: money(row.prices.renewal), transferCost: money(row.prices.transfer),
    note: 'One-year net rates. Catalog cached for up to one day. Minimum term unknown.',
  };
  estimates.set(tld, price);
  return price;
}

async function check(domain: string): Promise<CheckResult> {
  if (process.env.DOMENY_TV_PARTNER_WEBSITE !== 'true') {
    throw new ProviderError('Requires an authorized partner website');
  }
  if (checked.get(domain)) throw new ProviderError('Repeated Domeny.tv checks are prohibited');
  checked.set(domain, true);
  const { result: code } = await rpc('checkDomain', domain);
  switch (code) {
    case '1000': case '2': {
      const row = result(domain, 'available', 'registrar', 'Registrar reports available. Registry freshness unknown.');
      try { row.quote = await estimate(splitDomain(domain).tld); }
      catch { reportPartial('Domeny.tv estimate unavailable'); }
      return row;
    }
    case '1002': {
      // Only issue the slow extended command for a specific premium indication.
      const row = result(domain, 'premium', 'registrar', 'Premium purchase at Domeny.tv only.');
      try {
        const extended = await rpc('checkDomainExtended', domain);
        const reportedAmount = money(extended.price);
        if (extended.result !== '1000' || !['true', '1'].includes(extended.premium) || reportedAmount === undefined) {
          throw new Error('Unconfirmed premium price');
        }
        row.quote = { currency: 'UNKNOWN', premium: true, feesIncluded: false, reportedAmount,
          note: 'Net premium price. Currency and period unspecified by checkDomainExtended.' };
      } catch { reportPartial('Domeny.tv premium price unconfirmed'); }
      return row;
    }
    case '9076': return result(domain, 'registered', 'registrar', 'Registered domain');
    case '9029': case '9041': case '9077': return result(domain, 'reserved', 'registrar', 'Reserved domain');
    case '9028': case '9042': case '2302': case '9999':
      return result(domain, 'unavailable', 'registrar', 'Unavailable for registration');
    case '48': case '118': case '9078': case '9079':
      return result(domain, 'unsupported', 'registrar', 'Unsupported name or extension');
    case '123': case '1006': case '4009': case '4010': case '4011': case '4028':
      return result(domain, 'restricted', 'registrar', 'Registration restrictions apply');
    case '25': throw new ProviderError('Domeny.tv daily quota reached');
    default: return result(domain, 'failed', 'registrar', 'No definitive Domeny.tv response');
  }
}

export const providers: SearchProvider[] = [defineProvider({
  id: 'domeny-tv', name: 'Domeny.tv', upstream: 'domeny-tv',
  credentials: ['DOMENY_TV_LOGIN', 'DOMENY_TV_PASSWORD', 'DOMENY_TV_PARTNER_WEBSITE'],
  explicitOnly: true, batchSize: 1, bulk: false, concurrency: 1, maxRequests: 2,
  cacheMs: 60_000, metered: true, quotes: true, estimates: true,
  rateLimits: [{ units: 'requests', limit: 1000, windowMs: day }],
  notes: ['Partner website only. Confirm authorization and confidentiality with DOMENY_TV_PARTNER_WEBSITE=true.',
    'Single deployment. No periodic or repeated checks. Enforce your account quota across all clients.'],
  async check([domain]) { return [await check(domain)]; },
})];
