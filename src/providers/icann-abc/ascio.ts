import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { splitDomain } from '../../domain-utils.js';
import { readText, reportPartial, request, reserveSession } from '../../http.js';
import type { AvailabilityStatus, Price } from '../../types.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

const xml = new XMLParser({
  removeNSPrefix: true, parseTagValue: false, processEntities: false, ignoreAttributes: true,
  isArray: (_, path) => String(path).endsWith('.results.AvailabilityCheckResult') || String(path).endsWith('.Prices.PriceInfo'),
});
const v2 = 'http://www.ascio.com/2007/01';
const v3 = 'http://www.ascio.com/2013/02';
const credentials = ['ASCIO_ACCOUNT', 'ASCIO_PASSWORD'];
function escapeText(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
function auth() {
  return '<Account>' + escapeText(process.env.ASCIO_ACCOUNT!) + '</Account><Password>' +
    escapeText(process.env.ASCIO_PASSWORD!) + '</Password>';
}

async function soap(operation: 'LogIn' | 'LogOut' | 'AvailabilityCheck' | 'AvailabilityInfo' | 'GetPrices', data: string) {
  const modern = operation === 'AvailabilityInfo' || operation === 'GetPrices';
  const url = modern ? 'https://aws.ascio.com/v3/AscioService.svc' :
    'https://aws.ascio.com/2012/01/01/AscioService.svc';
  const action = modern ? operation :
    v2 + (operation === 'AvailabilityCheck' ? '/IDomainService/' : '/ISessionService/') + operation;
  const header = modern ? '<s:Header><SecurityHeaderDetails xmlns="' + v3 + '">' + auth() +
    '</SecurityHeaderDetails></s:Header>' : '';
  const ns = modern ? v3 + '/AscioService' : v2;
  const body = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="' + v3 +
    '" xmlns:a="http://schemas.microsoft.com/2003/10/Serialization/Arrays">' + header + '<s:Body><' +
    operation + ' xmlns="' + ns + '">' + (modern ? '<request>' + data + '</request>' : data) +
    '</' + operation + '></s:Body></s:Envelope>';
  const response = await request(url, {
    method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + action + '"' }, body,
  }, [], { retry: modern, cleanup: operation === 'LogOut' });
  const content = await readText(response);
  if (/<!DOCTYPE/i.test(content) || XMLValidator.validate(content) !== true) throw new Error('Invalid Ascio XML');
  const envelope = xml.parse(content)?.Envelope?.Body;
  const payload = envelope?.[operation + 'Response'];
  const details = payload?.[operation + 'Result'];
  if (envelope?.Fault || !details || (operation !== 'AvailabilityInfo' && details.ResultCode !== '200')) {
    throw new Error('Invalid Ascio response');
  }
  return modern ? details : payload;
}

function parsePrice(row: any, tld: string): Price | undefined {
  const now = Date.now();
  const prices = new Map<string, number>();
  for (const entry of row?.Prices?.PriceInfo ?? []) {
    const p = entry?.Product;
    if (p?.ObjectType !== 'DomainType' || p?.Tld?.toLowerCase() !== tld || p?.Period !== '1') continue;
    if ((entry.ValidFrom && !(Date.parse(entry.ValidFrom) <= now)) ||
        (entry.ValidTo && !(Date.parse(entry.ValidTo) > now))) continue;
    const value = money(entry.Price);
    if (value === undefined) continue;
    if (prices.has(p.OrderType)) return; // unresolved schedules or product variants
    prices.set(p.OrderType, value);
  }
  if (!prices.has('Register')) return;
  return {
    currency: row.Currency ?? 'UNKNOWN', registrationCost: prices.get('Register'),
    renewalCost: prices.get('Renew'), transferCost: prices.get('Transfer'),
    note: 'One-year rate. Minimum term not established.',
  };
}

function check(domain: string, code: string, message: string, type?: string, price?: Price): CheckResult {
  if (/old data/i.test(message)) return result(domain, 'unknown', 'indexed', 'Ascio returned older data.');
  const statuses: Record<string, AvailabilityStatus> = {
    '200': 'available', '201': 'unavailable', '203': 'premium', '204': 'unknown', '206': 'restricted',
    '402': 'unsupported', '414': 'unsupported', '415': 'unsupported',
  };
  let status = Object.hasOwn(statuses, code) ? statuses[code] : 'failed';
  if (status !== 'failed' && type === 'Reserved') status = 'reserved';
  if (status === 'available' && type === 'Premium') status = 'premium';
  const positive = status === 'available' || status === 'premium';
  return result(domain, status, 'registry', 'Ascio live registry lookup.',
    positive && price ? { ...price, premium: status === 'premium' } : undefined);
}

export const ascio = defineProvider({
  id: 'ascio', name: 'Ascio Web Service v3', upstream: 'ascio', credentials, batchSize: 1, quotes: true,
  notes: ['Requires an Ascio partner account and IP allowlisting. Live registry quality.'],
  async check([domain]) {
    const row = await soap('AvailabilityInfo', '<t:DomainName>' + domain + '</t:DomainName><t:Quality>Live</t:Quality>');
    if (typeof row.DomainName !== 'string') throw new Error('Ascio did not echo the checked name');
    return [check(row.DomainName, row.ResultCode, row.ResultMessage, row.DomainType, parsePrice(row, splitDomain(domain).tld))];
  },
  async estimate(tld) {
    const data = await soap('GetPrices', '<t:Date>' + new Date().toISOString() +
      '</t:Date><t:ObjectTypes><t:ObjectType>DomainType</t:ObjectType></t:ObjectTypes>' +
      '<t:OrderTypes><t:OrderType>Register</t:OrderType><t:OrderType>Renew</t:OrderType>' +
      '<t:OrderType>Transfer</t:OrderType></t:OrderTypes><t:Tlds><a:string>' + tld +
      '</a:string></t:Tlds><t:Periods><a:int>1</a:int></t:Periods>');
    return parsePrice(data, tld) ?? null;
  },
});

// v2 checks the cross product of labels and TLDs. Group by suffix so no
// additional names are disclosed or charged. v3 only accepts a single name.
export const ascioBatch = defineProvider({
  id: 'ascio-batch', name: 'Ascio Web Service v2', upstream: 'ascio', credentials, batchSize: 10, concurrency: 1,
  requestsPerBatch: 2, requestsPerDomain: 1,
  notes: ['Small live batches only. Use Ascio v3 for pricing.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      groups.set(tld, [...groups.get(tld) ?? [], sld]);
    }
    return reserveSession(groups.size + 2, async () => {
      const login = await soap('LogIn', '<session>' + auth() + '</session>');
      if (!login.sessionId || typeof login.sessionId !== 'string') throw new Error('Missing Ascio session');
      const session = '<sessionId>' + escapeText(login.sessionId) + '</sessionId>';
      const rows: CheckResult[] = [];
      try {
        for (const [tld, labels] of groups) {
          const data = await soap('AvailabilityCheck', session + '<domains>' +
            labels.map(sld => '<string>' + sld + '</string>').join('') +
            '</domains><tlds><string>' + tld + '</string></tlds><quality>Live</quality>');
          for (const row of data.results?.AvailabilityCheckResult ?? []) {
            if (typeof row?.DomainName !== 'string') continue;
            rows.push(row.Quality === 'Live' ? check(row.DomainName, row.StatusCode, row.StatusMessage) :
              result(row.DomainName, 'unknown', 'indexed', 'Live quality was not confirmed.'));
          }
        }
      } finally {
        await soap('LogOut', session).catch(() => reportPartial('Could not confirm Ascio session closure.'));
      }
      return rows;
    });
  },
});
