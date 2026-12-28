import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';
import { TtlCache } from '../cache.js';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { text } from '../http.js';
import { defineProvider, money, result, type CheckResult } from './base.js';

// Dreamscape's Reseller API guide, v2.1. Read-only SOAP actions are fixed here.
// The API guide shows direct APIResponse elements. The WSDL wraps them in return.
const url = 'https://soap.secureapi.com.au/API-2.1';
const writer = new XMLBuilder({ ignoreAttributes: false });
const reader = new XMLParser({ parseTagValue: false, processEntities: false, removeNSPrefix: true });
const flag = z.enum(['true', '1', 'false', '0']).transform(v => v === 'true' || v === '1');
const itemSchema = z.object({
  Item: z.string(), Available: flag, Price: z.string().optional(), RenewPrice: z.string().optional(),
  IsPremium: flag.optional(), CurrencyCode: z.string().optional(), Status: z.string().optional(),
  CheckingError: z.string().optional(),
});
const productSchema = z.object({
  Product: z.string(), MinimumPeriod: z.string().regex(/^[1-9]\d*$/), Price: z.string(),
});
const prices = new TtlCache<unknown[]>(0);

async function read(op: 'DomainCheck' | 'GetDomainPriceList', domains?: string[]): Promise<unknown[]> {
  const action = 'urn:API-2.1#API-2.1Server#' + op;
  const body = writer.build({
    'env:Envelope': {
      '@_xmlns:env': 'http://www.w3.org/2003/05/soap-envelope', '@_xmlns:ns1': url,
      'env:Header': { 'ns1:Authenticate': { AuthenticateRequest: {
        ResellerID: process.env.DREAMSCAPE_RESELLER_ID!, APIKey: process.env.DREAMSCAPE_API_KEY!,
      } } },
      'env:Body': { ['ns1:' + op]: domains ? { DomainCheckRequest: { DomainNames: { item: domains } } } : '' },
    },
  });
  const xml = await text(url, { method: 'POST', body,
    headers: { 'Content-Type': 'application/soap+xml; charset=utf-8; action="' + action + '"' } });
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid SOAP document');
  const envelope = reader.parse(xml)?.Envelope;
  const auth = envelope?.Header?.AuthenticateResponse;
  const authenticated = (auth?.return ?? auth)?.APIResponse;
  const response = envelope?.Body?.[op + 'Response'];
  const api = (response?.return ?? response)?.APIResponse;
  if (envelope?.Body?.Fault !== undefined || !flag.parse(authenticated?.Success) || authenticated.Errors ||
      !api || api.Errors || (api.Success !== undefined && !flag.parse(api.Success))) {
    throw new Error('Unsuccessful Dreamscape response');
  }
  const items = api[domains ? 'AvailabilityList' : 'DomainPriceList']?.item;
  if (!items) throw new Error('Missing SOAP result list');
  return Array.isArray(items) ? items : [items];
}

function parseCheck(value: unknown): CheckResult[] {
  const parsed = itemSchema.safeParse(value);
  if (!parsed.success) {
    // Keep malformed named rows so a second row for the same name remains ambiguous.
    const name = z.object({ Item: z.string() }).safeParse(value);
    return name.success ? [result(name.data.Item, 'failed', 'registrar', 'Invalid availability record')] : [];
  }
  const { Item: domain, Status, Available, Price, RenewPrice, CurrencyCode, IsPremium, CheckingError } = parsed.data;
  if (Status === 'au_conflicted') {
    return [result(domain, 'restricted', 'registrar', 'Australian priority eligibility details required')];
  }
  if (Status && Status !== 'normal') return [result(domain, 'unknown', 'registrar', 'Unrecognized availability status')];
  if (!Available) {
    if (CheckingError === 'Domain name already registered.') {
      return [result(domain, 'registered', 'registrar', 'Reseller reports an existing registration')];
    }
    if (CheckingError === 'Domain name is for resale.') {
      return [result(domain, 'unavailable', 'registrar', 'Resale only')];
    }
    if (!CheckingError || CheckingError === 'Domain name is not available for registration.') {
      return [result(domain, 'unavailable', 'registrar', 'Unavailable for registration')];
    }
  }
  if (CheckingError) return [result(domain, 'failed', 'registrar', 'Reseller search failed')];
  const amount = money(Price);
  const renewal = money(RenewPrice);
  return [result(domain, IsPremium ? 'premium' : 'available', 'registrar',
    'Reseller availability indication. Registry freshness unspecified.',
    amount === undefined && renewal === undefined ? undefined : {
      reportedAmount: amount, renewalTermCost: renewal, currency: CurrencyCode ?? 'UNKNOWN', premium: IsPremium,
      note: 'Buy and renewal prices for this name. The check does not specify the pricing period.',
    })];
}

export const providers = [defineProvider({
  id: 'dreamscape', name: 'Dreamscape Reseller System', upstream: 'dreamscape',
  credentials: ['DREAMSCAPE_RESELLER_ID', 'DREAMSCAPE_API_KEY'], batchSize: 2, quotes: true, metered: true,
  notes: ['SOAP reseller API 2.1 checks. Resale accepts a full domain and reports only an explicit resale flag.'],
  async check(domains) {
    return (await read('DomainCheck', domains)).flatMap(parseCheck);
  },
  async estimate(tld) {
    const rows = await prices.getOrLoad(process.env.DREAMSCAPE_RESELLER_ID!, () => read('GetDomainPriceList'));
    const products = rows.map(v => productSchema.safeParse(v)).flatMap(row =>
      row.success && row.data.Product.toLowerCase() === tld ? [row.data] : []);
    if (products.length !== 1) return null;
    const amount = money(products[0].Price);
    const years = Number(products[0].MinimumPeriod);
    if (amount === undefined || !Number.isSafeInteger(years)) return null;
    return {
      currency: 'UNKNOWN', reportedAmount: amount, minimumRegistrationYears: years,
      note: 'Product cost price. Currency and price period absent from the catalog.',
    };
  },
  async resale(query, tlds) {
    const domain = normalizeDomain(query);
    if (tlds.length && !tlds.includes(splitDomain(domain).tld)) return [];
    const records = await read('DomainCheck', [domain]);
    if (records.length !== 1) throw new Error('Ambiguous resale response');
    const row = itemSchema.parse(records[0]);
    if (normalizeDomain(row.Item) !== domain || row.Available && row.CheckingError ||
        row.Status && row.Status !== 'normal' && row.Status !== 'au_conflicted') {
      throw new Error('Invalid resale response');
    }
    if (!row.Available && row.CheckingError === 'Domain name is for resale.' && row.Status !== 'au_conflicted') {
      return [{ domain, kind: 'resale indication' }];
    }
    if (parseCheck(records[0]).some(item => item.status === 'failed')) throw new Error('Resale search failed');
    return [];
  },
})];
