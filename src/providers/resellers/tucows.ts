import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { splitDomain } from '../../domain-utils.js';
import { reportPartial, text } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { currency, termPrice, years } from './common.js';

const parser = new XMLParser({
  ignoreAttributes: false, parseTagValue: false, processEntities: false, trimValues: true,
});

async function enomCommand(command: string, parameters: Record<string, string>, format = 'xml') {
  const params = new URLSearchParams({
    command, uid: process.env.ENOM_USER!, pw: process.env.ENOM_API_TOKEN!, responsetype: format, ...parameters,
  });
  const data = await text('https://reseller.enom.com/interface.asp?' + params);
  if (format === 'text') {
    // Version 1 numbers its multi-domain fields only in the text/HTML formats.
    const fields = new Map<string, string>();
    for (const line of data.split(/\r?\n/)) {
      const key = /^([a-z0-9]+)=(.*)$/i.exec(line);
      if (key) {
        const name = key[1].toLowerCase();
        if (fields.has(name)) throw new Error('Duplicate Enom response field');
        fields.set(name, key[2].trim());
      }
    }
    if (fields.get('errcount') !== '0' || fields.get('done')?.toLowerCase() !== 'true') {
      throw new Error('Incomplete Enom response');
    }
    return fields;
  }
  const envelope = parser.parse(data)?.['interface-response'];
  if (envelope?.ErrCount !== '0' || envelope.Done?.toLowerCase() !== 'true') throw new Error('Enom command failed');
  return envelope;
}

const rrp = (code: string) => code === '210' ? 'available' : code === '211' ? 'unavailable' : 'failed';
function isTrue(value: unknown) { return typeof value === 'string' && value.toLowerCase() === 'true'; }

async function enomBatch(domains: string[]) {
  const fields: Map<string, string> = await enomCommand('Check', { Version: '1', DomainList: domains.join(',') }, 'text');
  const rows: CheckResult[] = [];
  for (const [key, domain] of fields) {
    const index = /^domainname(\d+)$/.exec(key)?.[1];
    if (index === undefined) continue;
    const state = rrp(fields.get('rrpcode' + index) ?? '');
    const premium = state === 'available' && isTrue(fields.get('ispremiumname' + index));
    const price = money(fields.get('premiumprice' + index));
    const quote = premium && price !== undefined
      ? { currency: 'USD', premium, registrationCost: price } : undefined;
    rows.push(result(domain, premium ? 'premium' : state, 'registry', 'Enom Check v1', quote));
  }
  return rows;
}

// Enom documents the Sld/Tld pair, without specifying XML wrapper names.
function suggestionPairs(node: unknown, depth = 0): string[] {
  if (!node || typeof node !== 'object' || depth > 6) return [];
  if ('Sld' in node && 'Tld' in node && typeof node.Sld === 'string' && typeof node.Tld === 'string') {
    return [node.Sld + '.' + node.Tld];
  }
  return Object.values(node).flatMap(value => suggestionPairs(value, depth + 1));
}

export const enom = defineProvider({
  id: 'enom', name: 'Enom', upstream: 'enom', credentials: ['ENOM_USER', 'ENOM_API_TOKEN'],
  batchSize: 30, quotes: true,
  notes: ['IP allowlist. Suppress query logging. Batch v1 prices are premium only. Single v2 offers include TLD properties.'],
  async check(domains) {
    const accepted = domains.filter(domain => splitDomain(domain).sld.length >= 2);
    const rejected = domains.filter(domain => !accepted.includes(domain))
      .map(domain => result(domain, 'unsupported', 'registrar', 'Enom requires two or more SLD characters'));
    if (!accepted.length) return rejected;
    if (accepted.length > 1) return rejected.concat(await enomBatch(accepted));
    const { sld, tld } = splitDomain(accepted[0]);
    const response = await enomCommand('Check', { SLD: sld, TLD: tld, Version: '2',
      IncludePrice: '1', IncludeProperties: '1', IncludeEAP: '1' });
    const row = response.Domains?.Domain;
    if (typeof row?.Name !== 'string') return rejected;
    const state = rrp(row.RRPCode);
    const premium = isTrue(row.IsPremium) || isTrue(row.IsPlatinum);
    const early = isTrue(row.IsEAP);
    const prices = row.Prices;
    const minimum = Number(row.Properties?.MinRegYear);
    // Check v2 documents US dollars as the default when Currency is empty.
    const quote = state === 'available' && prices
      ? termPrice(early ? prices.ExpectedCustomerSuppliedPrice : prices.Registration,
        prices.Currency || 'USD', minimum === 1 ? 1 : undefined, premium)
      : undefined;
    if (quote) {
      if (years(minimum)) quote.minimumRegistrationYears = minimum;
      quote.renewalCost = money(prices.Renewal);
      quote.transferCost = money(prices.Transfer);
      if (early) {
        quote.feesIncluded = true;
        quote.note = 'Enom customer-supplied price includes early access fee';
      }
    }
    return rejected.concat(result(row.Name, state === 'available' && premium ? 'premium' : state,
      'registry', 'Enom Check v2', quote));
  },
  async suggest(query, tlds, limit) {
    return suggestionPairs(await enomCommand('GetNameSuggestions', {
      SearchTerm: query, OnlyTldList: tlds.join(','), MaxResult: String(Math.min(100, limit)), Adult: 'false',
    }));
  },
  async resale(query, tlds, limit) {
    const response = await enomCommand('PL_Search', {
      Keyword: query, Tlds: tlds.join(','), NumRecs: String(limit), Offensive: 'true',
    });
    const items = [response.results?.item ?? []].flat();
    return items.filter(item => typeof item?.domain === 'string').map(item => ({
      domain: item.domain, price: money(item.price), currency: currency(response.results.currency || 'USD'),
      kind: 'aftermarket', upstream: 'sedo',
    }));
  },
});

type Value = string | string[] | { [key: string]: Value };
function encode(value: Value): string {
  if (typeof value === 'string') return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const type = Array.isArray(value) ? 'dt_array' : 'dt_assoc';
  const items = Object.entries(value).map(([key, v]) => '<item key="' + key + '">' + encode(v) + '</item>');
  return '<' + type + '>' + items.join('') + '</' + type + '>';
}

interface XcpNode {
  '@_key'?: string;
  '#text'?: string;
  dt_assoc?: { item: XcpNode | XcpNode[] };
  dt_array?: { item: XcpNode | XcpNode[] };
}

function decode(node: XcpNode, depth = 0): any {
  if (depth > 12) throw new Error('Invalid XCP nesting');
  const children = (node.dt_assoc || node.dt_array)?.item;
  if (!children) return node['#text'];
  const pairs = new Map<string, unknown>();
  for (const item of [children].flat()) {
    const key = item['@_key'];
    if (!key || pairs.has(key)) throw new Error('Invalid XCP field');
    pairs.set(key, decode(item, depth + 1));
  }
  return node.dt_array ? [...pairs.values()] : Object.fromEntries(pairs);
}

async function opensrsCommand(action: string, attributes: Value) {
  const body = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>' +
    '<!DOCTYPE OPS_envelope SYSTEM "ops.dtd"><OPS_envelope><header><version>0.9</version></header><body><data_block>' +
    encode({ protocol: 'XCP', action, object: 'DOMAIN', attributes }) + '</data_block></body></OPS_envelope>';
  // OpenSRS XCP requires its two-pass legacy signature over the exact wire bytes.
  const sign = (input: string) => createHash('md5').update(input).update(process.env.OPENSRS_API_KEY!).digest('hex');
  const raw = await text('https://rr-n1-tor.opensrs.net:55443/', {
    method: 'POST', body, headers: {
      'Content-Type': 'text/xml', 'X-Username': process.env.OPENSRS_USERNAME!, 'X-Signature': sign(sign(body)),
    },
  });
  const data = decode(parser.parse(raw).OPS_envelope.body.data_block);
  if (data?.is_success !== '1' || data.action?.toLowerCase() !== 'reply') throw new Error('OpenSRS command failed');
  return data;
}

async function search(query: string, tlds: string[], limit: number, services: string[]) {
  const suffixes = tlds.map(tld => '.' + tld);
  const overrides = Object.fromEntries(services.map(service =>
    [service, { ...(suffixes.length ? { tlds: suffixes } : {}), maximum: String(Math.min(50, limit)) }]));
  const response = await opensrsCommand('NAME_SUGGEST', {
    searchstring: query, services, service_override: overrides,
  });
  return services.flatMap(service => {
    const data = response.attributes?.[service];
    if (data?.is_success !== '1' || !Array.isArray(data.items)) {
      reportPartial('OpenSRS search service unavailable');
      return [];
    }
    return data.items.filter((row: { domain: string; status: string }) =>
      row?.status === 'available' && typeof row.domain === 'string'
    ).map((row: { domain: string; price?: string }) => ({
      domain: row.domain, price: money(row.price), currency: 'USD', kind: service,
    }));
  });
}

export const opensrs = defineProvider({
  id: 'opensrs', name: 'OpenSRS', upstream: 'opensrs',
  credentials: ['OPENSRS_USERNAME', 'OPENSRS_API_KEY'], batchSize: 1, quotes: true,
  notes: ['Uncached XCP lookup. Premium names may look unavailable if the reseller tier is disabled.'],
  async check([domain]) {
    const reply = await opensrsCommand('LOOKUP', { domain, no_cache: '1' });
    const attr = reply.attributes;
    if (reply.response_code === '211' && attr?.status === 'taken') {
      return [result(domain, 'unavailable', 'registry', 'OpenSRS returned taken or premium tier disabled')];
    }
    if (reply.response_code !== '210' || attr?.status !== 'available') return [];
    let premium = attr.reason === 'Premium Name';
    let quote;
    try {
      const prices = await opensrsCommand('GET_PRICE', { domain, reg_type: 'new', all_periods: '1' });
      const data = prices.attributes;
      if (prices.response_code !== '200' || !data) throw new Error('Invalid price');
      const term = Object.keys(data.prices ?? {}).map(Number).filter(years).sort((a, b) => a - b)[0];
      premium ||= data.is_registry_premium === '1';
      quote = termPrice(term ? data.prices[term] : data.price, 'USD', term, premium);
      if (quote) quote.feesIncluded = true;
    } catch {
      reportPartial('OpenSRS price unavailable');
    }
    return [result(domain, premium ? 'premium' : 'available', 'registry', 'Uncached OpenSRS registry lookup', quote)];
  },
  async suggest(query, tlds, limit) {
    return (await search(query, tlds, limit, ['suggestion'])).map(row => row.domain);
  },
  resale(query, tlds, limit) {
    return search(query, tlds, limit, ['premium', 'premium_make_offer', 'premium_brokered_transfer']);
  },
});
