import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { splitDomain } from '../../domain-utils.js';
import { text } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

// BookMyName documents PHP's non-WSDL SoapClient RPC/encoded binding. Production
// uses its published TLS host, never the plain HTTP OT&E examples.
const endpoint = 'https://api.bookmyname.com/apis.cgi';
const parser = new XMLParser({ removeNSPrefix: true, processEntities: false, parseTagValue: false });
const encoder = new XMLBuilder({ ignoreAttributes: false });

// SOAP RPC maps can be returned as named members or Apache Map key/value items.
function unpack(value: any): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing SOAP map');
  if (!value.item) return value;
  const output = Object.create(null);
  for (const item of [value.item].flat()) {
    if (typeof item?.key !== 'string' || Object.hasOwn(output, item.key)) throw new Error('Invalid SOAP map');
    output[item.key] = item.value;
  }
  return output;
}

async function query(operation: 'domain_check' | 'domain_multicheck', args: string[]) {
  const params = [process.env.BOOKMYNAME_ID!, process.env.BOOKMYNAME_PASSWORD!, ...args];
  const payload = encoder.build({
    's:Envelope': {
      '@_xmlns:s': 'http://schemas.xmlsoap.org/soap/envelope/',
      '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      '@_xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
      '@_xmlns:b': endpoint,
      '@_s:encodingStyle': 'http://schemas.xmlsoap.org/soap/encoding/',
      's:Body': {
        ['b:' + operation]: Object.fromEntries(params.map((value, i) =>
          ['param' + i, { '@_xsi:type': 'xsd:string', '#text': value }])),
      },
    },
  });
  const content = await text(endpoint, { method: 'POST', body: payload,
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"' + endpoint + '#' + operation + '"' } });
  if (/<!DOCTYPE/i.test(content) || XMLValidator.validate(content) !== true) throw new Error('Invalid SOAP response');
  const body = parser.parse(content)?.Envelope?.Body;
  if (body?.Fault) throw new Error('BookMyName SOAP fault');
  const response = body?.[operation + 'Response'];
  return unpack(response?.return ?? response);
}

function status(domain: string, value: unknown) {
  switch (value) {
    case '1': return result(domain, 'available', 'registrar', 'BookMyName reports availability. Freshness unspecified.');
    case '0': return result(domain, 'unavailable', 'registrar', 'Unavailable at BookMyName.');
    case '2': return result(domain, 'reserved', 'registrar', 'Reserved for a French municipality.');
    default: return result(domain, 'failed', 'registrar', 'Invalid BookMyName status.');
  }
}

export const bookmyname = defineProvider({
  id: 'bookmyname', name: 'BookMyName', upstream: 'bookmyname',
  credentials: ['BOOKMYNAME_ID', 'BOOKMYNAME_PASSWORD'], batchSize: 10, requestsPerDomain: 1,
  notes: ['Partner API. One native domain_multicheck per label, exact domain_check for single names.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      groups.set(sld, [...groups.get(sld) ?? [], tld]);
    }
    const rows: CheckResult[] = [];
    for (const [sld, tlds] of groups) {
      if (tlds.length > 1) {
        const response = await query('domain_multicheck', [sld, tlds.join(' ')]);
        if (response.retcode !== '1' || response.retval !== '1') continue;
        const fields = unpack(response.retfields);
        for (const tld of tlds) {
          if (Object.hasOwn(fields, tld)) rows.push(status(sld + '.' + tld, fields[tld]));
        }
        continue;
      }
      const name = sld + '.' + tlds[0];
      const { retcode, retval } = await query('domain_check', [name]);
      if (retcode === '1') rows.push(status(name, retval));
      else if (retcode === '-1') {
        switch (retval) {
          case '-2': rows.push(status(name, '0')); break;
          case '-3': rows.push(result(name, 'unsupported', 'registrar', 'Unsupported TLD.')); break;
          case '-4': rows.push(result(name, 'unavailable', 'registry', 'Unavailable at the registry.')); break;
          case '-6': rows.push(result(name, 'reserved', 'registrar', 'Specific reservation.')); break;
          case '-8': rows.push(result(name, 'unavailable', 'registrar', 'Registration in progress.')); break;
          case '-7': case '-9': case '-10':
            rows.push(result(name, 'restricted', 'registrar', 'Restricted or requires special handling.')); break;
          default: rows.push(status(name, undefined));
        }
      }
    }
    return rows;
  },
});
