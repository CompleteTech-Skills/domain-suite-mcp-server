import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, reportPartial, text } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { adapter } from './epp.js';
import { nameslink } from './sdk/nameslink.js';
import { adac, isProxy } from './sdk/realtime.js';

const interval = z.object({ low: z.number().nonnegative(), high: z.number().nonnegative() })
  .refine(pair => pair.high >= pair.low);
const range = z.object({
  currency: z.literal('USD'), tld: z.string(), updatedAt: z.string().datetime(),
  registration: interval, renewal: interval.nullish(), transfer: interval.nullish(),
  premiumLikely: z.boolean().nullish(),
});
const availability = z.object({
  status: z.literal('ok'), error: z.null(),
  data: z.object({
    domain: z.string(), available: z.boolean(), source: z.enum(['rdap', 'whois']),
    registrableDomain: z.string().optional(), isSubdomain: z.boolean().optional(),
    lifecycle: z.string().nullish(), pricing: z.unknown(),
  }),
});

const apiverve = defineProvider({
  id: 'apiverve', name: 'APIVerve', upstream: 'apiverve',
  credentials: ['APIVERVE_API_KEY'], metered: true, batchSize: 200, estimates: true, maxRequests: 1,
  notes: ['10 credits per successful lookup. Paid plans include weekly estimates and support bulk checks.'],
  async check(domains) {
    const url = 'https://api.apiverve.com/v1/domainavailability';
    const headers = { 'x-api-key': process.env.APIVERVE_API_KEY!, 'content-type': 'application/json' };
    const response = domains.length === 1
      ? { results: [await json(url + '?domain=' + domains[0], { headers })], rateLimited: 0 }
      : z.object({ status: z.literal('ok'), results: z.array(z.unknown()).max(200),
          rateLimited: z.number().int().nonnegative().default(0) }).parse(await json(
        url + '/batch', { method: 'POST', headers, body: JSON.stringify({ requests: domains.map(domain => ({ domain })) }) }
      ));
    if (response.rateLimited) reportPartial('APIVerve rate-limited some items. Wait for the next plan window.');
    return response.results.flatMap(row => {
      const parsed = availability.safeParse(row);
      if (!parsed.success || parsed.data.data.isSubdomain) return [];
      const { domain, source, available, pricing, lifecycle, registrableDomain } = parsed.data.data;
      let tld;
      try {
        tld = splitDomain(domain).tld;
        if (registrableDomain && normalizeDomain(domain) !== normalizeDomain(registrableDomain)) return [];
      } catch { return []; }
      const price = range.safeParse(pricing).data;
      const estimate = price && price.tld === tld ? {
        currency: price.currency, registrationCost: price.registration.low, renewalCost: price.renewal?.low,
        transferCost: price.transfer?.low, exact: false,
        note: 'Weekly independent low estimates at ' + price.updatedAt +
          '. Registration high ' + price.registration.high +
          (price.renewal ? ', renewal high ' + price.renewal.high : '') +
          (price.transfer ? ', transfer high ' + price.transfer.high : '') +
          (price.premiumLikely ? '. Possible premium name.' : '.'),
      } : undefined;
      if ((available && lifecycle && lifecycle !== 'available') || (!available && lifecycle === 'available')) return [];
      const status = available ? 'unknown' : ['registered', 'expiring', 'deleting'].includes(lifecycle ?? '')
        ? 'registered' : 'unavailable';
      return [result(domain, status, source, available
        ? 'No matching registration. Registry eligibility remains unknown.'
        : 'Registration data lookup reported the name taken.', estimate)];
    });
  },
});

// ISO numeric currency identifiers from NicNames. Retain unfamiliar codes
// explicitly without assigning an ISO alphabetic currency or comparing them.
const currencies = new Map([[840, 'USD'], [978, 'EUR'], [826, 'GBP'], [980, 'UAH'], [124, 'CAD'], [36, 'AUD']]);
const offer = z.object({
  amt: z.number().finite().nonnegative(), ccy: z.number().int().nonnegative().max(999), op: z.string(),
  period: z.object({ unit: z.literal('YEARS'), value: z.number().int().positive() }),
});

const nicnames = defineProvider({
  id: 'nicnames', name: 'NicNames', upstream: 'nicnames', credentials: ['NICNAMES_API_KEY'],
  batchSize: 1, quotes: true,
  async check([domain]) {
    const body = z.object({
      domainName: z.string(),
      availableFor: z.enum(['NONE', 'CREATE', 'TRANSFER', 'RENEW', 'RESTORE', 'UPDATE']),
      tier: z.enum(['REGULAR', 'PREMIUM', 'UNKNOWN']), price: z.array(z.unknown()),
    }).parse(await json('https://api.nicnames.com/2/domain/' + domain + '/check',
      { headers: { 'x-api-key': process.env.NICNAMES_API_KEY! } }));
    const prices = body.price.flatMap(v => offer.safeParse(v).data ?? []);
    const create = prices.filter(p => p.op === 'CREATE').sort((a, b) => a.period.value - b.period.value)[0];
    if (body.availableFor !== 'CREATE') {
      return [result(body.domainName, 'unavailable', 'registrar', 'Registration operation unavailable.')];
    }
    const annual = (operation: string) =>
      prices.find(p => p.op === operation && p.ccy === create.ccy && p.period.value === 1)?.amt;
    const quote = create && {
      currency: currencies.get(create.ccy) ?? 'UNKNOWN', minimumRegistrationYears: create.period.value,
      registrationCost: create.period.value === 1 ? create.amt : undefined, totalInitialCost: create.amt,
      premium: body.tier === 'UNKNOWN' ? undefined : body.tier === 'PREMIUM',
      renewalCost: annual('RENEW'), transferCost: annual('TRANSFER'),
      note: 'Shortest offered registration period. ISO 4217 currency number ' + create.ccy + '.',
    };
    return [result(body.domainName, body.tier === 'PREMIUM' ? 'premium' : 'available',
      'registrar', 'Registrar offers the create operation. Registry freshness unspecified.', quote)];
  },
});

const metaregistrar = defineProvider({
  id: 'metaregistrar', name: 'Metaregistrar', upstream: 'metaregistrar',
  credentials: ['METAREGISTRAR_TOKEN'], batchSize: 5, quotes: true,
  async check(domains) {
    const response = z.object({ status: z.literal('ok'), results: z.array(z.unknown()) }).parse(
      await json('https://api.metaregistrar.com/domain/check', {
        method: 'POST', headers: { token: process.env.METAREGISTRAR_TOKEN!, 'content-type': 'application/json' },
        body: JSON.stringify({ name: domains }),
      }));
    return response.results.flatMap(raw => {
      const row = z.object({
        name: z.string(), available: z.boolean(), premium: z.boolean(),
        premiumPrice: z.unknown(), premiumRecurringPrice: z.unknown(), premiumPriceCurrency: z.string().nullish(),
      }).safeParse(raw).data;
      if (!row) return [];
      // A premium surcharge is not the total price of registration.
      const extra = row.premium ? money(row.premiumPrice) : undefined;
      const quote = extra !== undefined ? {
        currency: row.premiumPriceCurrency ?? 'UNKNOWN', reportedAmount: extra,
        premium: true, unit: 'premium surcharge, provider units', renewalTermCost: money(row.premiumRecurringPrice),
        note: 'Premium surcharge only. The standard registration charges still apply.',
      } : undefined;
      return [result(row.name, row.available ? row.premium ? 'premium' : 'available' : 'unavailable',
        'registrar', 'Metaregistrar eligibility check. Registry freshness unspecified.', quote)];
    });
  },
});

const xml = new XMLParser({ parseTagValue: false, processEntities: false });
async function oxxaOrder(command: 'domain_check' | 'pricecheck', tld: string, sld?: string) {
  const params = new URLSearchParams({
    apiuser: process.env.OXXA_API_USER!, apipassword: process.env.OXXA_API_PASSWORD!, command, tld,
  });
  if (sld) params.set('sld', sld);
  const body = await text('https://api.oxxa.com/command.php?' + params, {}, 'iso-8859-1');
  if (/<!DOCTYPE/i.test(body) || XMLValidator.validate(body) !== true) throw new Error('Invalid XML');
  const order = xml.parse(body)?.channel?.order;
  if (order?.command !== command || order.done !== 'TRUE' || order.order_complete !== 'TRUE' ||
      order.tld?.toLowerCase() !== tld) throw new Error('Invalid order envelope');
  return order;
}

const oxxa = defineProvider({
  id: 'oxxa', name: 'OXXA', upstream: 'oxxa', credentials: ['OXXA_API_USER', 'OXXA_API_PASSWORD'],
  batchSize: 1, rateLimits: [{ units: 'requests', windowMs: 86_400_000, limit: 9999 }],
  notes: ['OXXA requires credentials in HTTPS query parameters. Keep URL logs disabled.'],
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    const order = await oxxaOrder('domain_check', tld, sld);
    const status = order.status_code === 'XMLOK 10' ? 'unavailable' : order.status_code === 'XMLOK 11'
      ? 'available' : 'failed';
    return [result(order.sld + '.' + order.tld, status, 'registrar', 'OXXA status. Registry freshness unspecified.')];
  },
  async estimate(tld) {
    const order = await oxxaOrder('pricecheck', tld);
    if (order.status_code !== 'XMLOK 27' || !order.details) return null;
    // The top-level price is the charge for making this API call.
    const charges = Object.values(order.details).flatMap(raw => z.object({
      commandname: z.string(), tld: z.string(), price: z.string(), period: z.literal('1'),
      currency: z.string().regex(/^[A-Z]{3}$/),
    }).safeParse(raw).data ?? []).filter(row => row.tld.toLowerCase() === tld);
    const currency = charges.find(row => row.commandname.toLowerCase() === 'register')?.currency;
    if (!currency) return null;
    const price = (command: string) =>
      money(charges.find(row => row.currency === currency && row.commandname.toLowerCase() === command)?.price);
    return { currency, registrationCost: price('register'), renewalCost: price('renew'), transferCost: price('transfer') };
  },
});

const hostmaster = adapter({
  id: 'hostmaster-ua', name: 'Hostmaster UA', suffixes: ['ua'], domainUri: 'http://hostmaster.ua/epp/domain-1.1',
  objectUris: ['urn:ietf:params:xml:ns:epp-1.0', 'http://hostmaster.ua/epp/contact-1.1', 'http://hostmaster.ua/epp/host-1.1'],
  host: 'epp.hostmaster.ua', mtls: true, batch: 10,
  // Allow three commands per session (login, check, logout).
  limits: [{ units: 'requests', limit: 333, windowMs: 60_000 }, { units: 'requests', limit: 50, windowMs: 1000 }],
});
const pandi = adapter({ id: 'pandi', name: 'PANDI', suffixes: ['id'], mtls: 'optional', batch: 5 });
// The .IN accreditation procedure specifies a two-name domain check. Require
// the registrar's production host and only negotiate the standard EPP mapping.
const nixi = adapter({ id: 'nixi', name: 'NIXI', suffixes: ['in'], mtls: true, batch: 2 });

const resellerEpp = adapter({
  id: 'metaregistrar', name: 'Metaregistrar', zones: [], port: 7000, batch: 5,
});
const metaregistrarEpp = defineProvider({
  ...resellerEpp,
  notes: ['For Metaregistrar EPP users. Pin the assigned production host and permitted zone.'],
  async check(domains) {
    if (/test|ote\d*\./i.test(process.env.EPP_METAREGISTRAR_HOST ?? '')) {
      throw new Error('Require the assigned production EPP hostname');
    }
    // Unlike a registry EPP connection, this terminates at a reseller gateway.
    return (await resellerEpp.check!(domains)).map(row => ({
      ...row, evidence: 'registrar', note: 'Metaregistrar EPP result. Registry freshness unspecified.',
    }));
  },
});

export const providers: SearchProvider[] = [
  apiverve, nicnames, metaregistrar, metaregistrarEpp, oxxa, nameslink, adac, isProxy, hostmaster, pandi, nixi,
];
