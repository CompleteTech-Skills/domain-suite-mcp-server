import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { TtlCache } from '../../cache.js';
import { text } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

// SOAP 1.1 RPC/encoded. These two operation names are the entire dispatch set.
const parser = new XMLParser({
  removeNSPrefix: true, processEntities: false, parseTagValue: false,
  isArray: tag => tag === 'item',
});
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function soap(command: 'bulkCheckDomain' | 'getDomainPricing', domains?: string[]) {
  const list = domains ? `<domainList xsi:type="tns:domainListRequest" enc:arrayType="xsd:string[${domains.length}]">` +
    domains.map(name => `<item xsi:type="xsd:string">${xml(name)}</item>`).join('') + '</domainList>' : '';
  const body = `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="urn:WholesaleSystem"
    xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:enc="http://schemas.xmlsoap.org/soap/encoding/">
    <s:Body><tns:${command} s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
    <request xsi:type="tns:${command}Request">
    <resellerID xsi:type="xsd:string">${xml(process.env.SYNERGY_RESELLER_ID!)}</resellerID>
    <apiKey xsi:type="xsd:string">${xml(process.env.SYNERGY_API_KEY!)}</apiKey>${list}
    </request></tns:${command}></s:Body></s:Envelope>`;
  const payload = await text('https://api.synergywholesale.com/server.php', {
    method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"urn:WholesaleSystem#${command}"` },
    body,
  });
  if (/<!DOCTYPE/i.test(payload) || XMLValidator.validate(payload) !== true) throw new Error('Invalid SOAP XML');
  const envelope = parser.parse(payload)?.Envelope?.Body;
  const data = envelope?.[command + 'Response']?.return;
  const items = data?.[domains ? 'domainList' : 'pricing']?.item;
  if (envelope?.Fault || data?.status?.toLowerCase() !== 'ok' || !Array.isArray(items)) {
    throw new Error('Synergy SOAP failure');
  }
  return items as Record<string, string>[];
}

const yes = (flag: string) => flag === 'true' || flag === '1';
const no = (flag: string) => flag === 'false' || flag === '0';
const catalog = new TtlCache<Record<string, string>[]>(0);

export const synergy = defineProvider({
  id: 'synergy-wholesale', name: 'Synergy Wholesale', upstream: 'synergy-wholesale',
  credentials: ['SYNERGY_RESELLER_ID', 'SYNERGY_API_KEY'], batchSize: 30, quotes: true,
  notes: ['Enable API access and allowlist the calling IP. Prices are in Australian dollars including GST.'],
  async check(domains) {
    const rows = await soap('bulkCheckDomain', domains);
    return rows.map(row => {
      const domain = row.domain;
      if (yes(row.requiresMembership) || yes(row.requiresApplication) || yes(row.preorderAvailable)) {
        return result(domain, 'restricted', 'registrar', 'Membership, application or preorder restrictions');
      }
      if (no(row.available)) return result(domain, 'unavailable', 'registrar', 'Synergy reports unavailable');
      if (!yes(row.available)) return result(domain, 'failed', 'registrar', 'Invalid Synergy availability');
      const premium = yes(row.premium) ? true : no(row.premium) ? false : undefined;
      const cost = money(row.costPrice);
      return result(domain, premium ? 'premium' : 'available', 'registrar',
        'Synergy bulkCheckDomain. Registry freshness unspecified.', cost === undefined ? undefined : {
          currency: 'AUD', totalInitialCost: cost, premium,
          note: 'Price covers the registry minimum. The response omits its duration.',
        });
    });
  },
  async estimate(tld) {
    const rows = await catalog.getOrLoad('pricing', () => soap('getDomainPricing'));
    const entry = rows.find(row => row.tld?.toLowerCase() === tld);
    if (!entry) return null;
    const years = money(entry.minPeriod);
    const total = years ? money(entry['register_' + years + '_year']) : undefined;
    const annual = money(entry.register_1_year);
    if (annual === undefined && total === undefined) return null;
    return {
      currency: 'AUD', registrationCost: annual, totalInitialCost: total, minimumRegistrationYears: years,
      renewalCost: money(entry.renew), transferCost: money(entry.transfer),
      promotion: entry.sale ? 'Sale table present. Standard rates shown.' : undefined,
    };
  },
});
