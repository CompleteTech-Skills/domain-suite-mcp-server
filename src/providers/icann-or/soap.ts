import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';
import { splitDomain } from '../../domain-utils.js';
import { readText, request } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

const builder = new XMLBuilder({ ignoreAttributes: false });
const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false });

async function soap(url: string, action: string, body: object, cookie?: string) {
  const xml = builder.build({ 's:Envelope': {
    '@_xmlns:s': 'http://schemas.xmlsoap.org/soap/envelope/', 's:Body': body,
  } });
  const response = await request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + action + '"',
      ...(cookie ? { Cookie: 'SOAPClient=' + cookie } : {}),
    },
    body: xml,
  }, [], { retry: false });
  const data = await readText(response);
  if (/<!DOCTYPE/i.test(data) || XMLValidator.validate(data) !== true) throw new Error('Invalid SOAP envelope');
  const envelope = parser.parse(data)?.Envelope?.Body;
  if (!envelope || envelope.Fault) throw new Error('SOAP request failed');
  return envelope;
}

async function regtonsCall(operation: 'Login' | 'Check_Domain' | 'Prices', args: object) {
  // Document/literal WSDL. Only the outer operation is namespace-qualified.
  const body = await soap('https://regtons.com/soap/cmd.php?soap_format=1',
    'http://regtons.com/wsdl#' + operation, {
      ['r:' + operation]: { '@_xmlns:r': 'http://regtons.com/types', ...args },
    });
  const row = body[operation + '_Container']?.response;
  if (row?.status !== 'ok' || !row.data || row.error) throw new Error('Regtons operation failed');
  return row.data;
}

async function regtonsLogin() {
  const data = await regtonsCall('Login', { login: process.env.REGTONS_LOGIN!, password: process.env.REGTONS_PASSWORD! });
  return z.string().min(1).parse(data.ssid);
}

const regtonsRate = z.object({
  amount: z.string(), amount_with_trustee: z.string().optional(), premium: z.enum(['0', '1']).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const regtonsDomain = z.object({
  name: z.string(), avail: z.enum(['0', '1']), existing_claim_id: z.string().optional(),
  price: regtonsRate.optional(), price_renew: regtonsRate.optional(), price_transfer: regtonsRate.optional(),
});

export const regtons = defineProvider({
  id: 'regtons', name: 'Regtons', upstream: 'regtons', batchSize: 1, quotes: true, requestsPerBatch: 2,
  credentials: ['REGTONS_LOGIN', 'REGTONS_PASSWORD'], optional: ['REGTONS_INFO_LANGUAGE'],
  notes: ['Regtons API user. For .info IDNs set the registry language code. TLD Prices omits the account currency.'],
  async check([domain]) {
    const lang = process.env.REGTONS_INFO_LANGUAGE;
    const requiresLanguage = domain.startsWith('xn--') && splitDomain(domain).tld === 'info';
    if (requiresLanguage && !lang) return [result(domain, 'unsupported', 'registrar', 'IDN language required')];
    const row = regtonsDomain.parse(await regtonsCall('Check_Domain', {
      ssid: await regtonsLogin(), domain, ...(requiresLanguage ? { params: { lang_info: lang } } : {}),
    }));
    if (row.existing_claim_id) return [result(row.name, 'restricted', 'registrar', 'Trademark claim blocks API registration')];
    if (row.avail === '0') return [result(row.name, 'unavailable', 'registrar', 'Regtons reports unavailable')];
    const price = row.price;
    const premium = price?.premium;
    return [result(row.name, premium === '1' ? 'premium' : 'available', 'registrar',
      'Regtons check. Registry freshness not specified.', price && {
        currency: price.currency, reportedAmount: money(price.amount_with_trustee ?? price.amount),
        premium: premium === undefined ? undefined : premium === '1',
        renewalTermCost: row.price_renew?.currency === price.currency ? money(row.price_renew.amount) : undefined,
        transferCost: row.price_transfer?.currency === price.currency ? money(row.price_transfer.amount) : undefined,
        note: 'Includes trustee where applicable. Registration and renewal periods not reported.',
      })];
  },
  async estimate(tld) {
    const data = await regtonsCall('Prices', { ssid: await regtonsLogin(), tld });
    if (data?.tld !== tld) return null;
    const rows = z.array(z.object({ type: z.string(), value: z.string() })).parse([data.prices].flat());
    const price = (type: string) => money(rows.find(row => row.type === type)?.value);
    const years = money(data.minyear);
    return price('register') === undefined ? null : {
      currency: 'UNKNOWN', minimumRegistrationYears: years, reportedAmount: price('register'),
      registrationCost: years === 1 ? price('register') : undefined,
      renewalTermCost: price('renew'), transferCost: price('transfer'),
    };
  },
});

type R01Operation = 'logIn' | 'logOut' | 'checkDomainAvailable' | 'getAuctionDomains';
async function r01Call(operation: R01Operation, args: object, cookie?: string) {
  const ns = 'urn:RegbaseSoapInterface';
  const body = await soap('https://partner.r01.ru:1443/partner_api.khtml', ns + '#' + operation, {
    ['r:' + operation]: {
      '@_xmlns:r': ns, '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      '@_xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
      '@_s:encodingStyle': 'http://schemas.xmlsoap.org/soap/encoding/',
      ...Object.fromEntries(Object.entries(args).map(([key, value]) => [
        key, typeof value === 'object' ? value : {
          '@_xsi:type': typeof value === 'number' ? 'xsd:int' : 'xsd:string', '#text': value,
        },
      ])),
    },
  }, cookie);
  const response = body[operation + 'Response']?.return;
  if (!response?.status) throw new Error('R01 request failed');
  return response;
}

async function session<T>(query: (cookie: string) => Promise<T>) {
  const login = await r01Call('logIn', { login: process.env.R01_LOGIN!, password: process.env.R01_PASSWORD! });
  const { message, code, name } = login.status;
  if (name !== 'RETURNING_SESSION_NAME' || code !== '1' || typeof message !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(message)) {
    throw new Error('R01 unavailable');
  }
  try { return await query(message); }
  finally { await r01Call('logOut', {}, message); }
}

export const r01 = defineProvider({
  id: 'r01', name: 'R01', upstream: 'r01', batchSize: 1, concurrency: 1, explicitOnly: true, bulk: false,
  credentials: ['R01_LOGIN', 'R01_PASSWORD'], notes: ['Partner account. Auction search requires separate authorization.'],
  async check([domain]) {
    const response = await session(cookie => r01Call('checkDomainAvailable', { domain_name: domain }, cookie));
    const { code, name } = response.status;
    if (code === '0' && ['NO_SUCH_ZONE', 'UNSUPPORTED_ZONE'].includes(name)) {
      return [result(domain, 'unsupported', 'registrar', 'Unsupported R01 zone')];
    }
    if (code === '1') {
      if (response.available === '1' && name === 'DOMAIN_AVAILABLE') {
        return [result(domain, 'available', 'registrar', 'R01 reports available. Registry freshness not specified.')];
      }
      if (response.available === '0') {
        if (name === 'DOMAIN_ALREADY_EXISTS') return [result(domain, 'registered', 'registrar', 'Existing registration')];
        if (name === 'RESERVED_DOMAIN_NAME') return [result(domain, 'reserved', 'registrar', 'Reserved name')];
        if (name === 'FORBIDDEN_DOMAIN_NAME') return [result(domain, 'restricted', 'registrar', 'Forbidden name')];
      }
    }
    return [result(domain, 'failed', 'registrar', 'Unconfirmed R01 result')];
  },
  async resale(query, _tlds, limit) {
    if (!/^[a-zA-Z0-9.-]+$/.test(query)) return [];
    const row = await session(cookie => r01Call('getAuctionDomains', {
      params: { '@_xsi:type': 'r:au_domainparams', domain: query }, strict: 0,
      sort_field: 'domain', sort_dir: 'asc', limit: limit <= 10 ? 10 : limit <= 25 ? 25 : 100, page: 1,
    }, cookie));
    if (row.status.code !== '1') throw new Error('R01 auction access unavailable');
    if (row.status.name === 'NOTHING_FOUND') return [];
    const entries = row.data?.au_domainarray?.item;
    const prices = z.array(z.object({
      name: z.string(), currency: z.string().regex(/^[A-Z]{3}$/), price: z.string(), next_bid: z.string(),
    })).parse([entries].flat());
    return prices.map(item => ({
      domain: item.name, kind: 'auction', price: money(item.price), currency: item.currency, nextBid: money(item.next_bid),
    }));
  },
});
