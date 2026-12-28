import { callMcp } from './mcp/client.js';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { TtlCache } from '../cache.js';
import { json, readText, reportPartial, request, text } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';

// Markmonitor explicitly allows "available" based on lack of registry response.
// Its domain-specific price excludes any additional services returned separately.
const markmonitor = defineProvider({
  id: 'markmonitor', name: 'Markmonitor', upstream: 'markmonitor',
  credentials: ['MARKMONITOR_API_KEY', 'MARKMONITOR_USERNAME', 'MARKMONITOR_PASSWORD'],
  batchSize: 1, concurrency: 1, quotes: true, maxRequests: 12,
  async check([domain]) {
    const base = 'https://api.markmonitor.com/domains/v2/';
    const headers = { 'X-API-KEY': process.env.MARKMONITOR_API_KEY!, 'Content-Type': 'application/json' };
    const login = await request(base + 'login', {
      method: 'POST', headers, body: JSON.stringify({
        username: process.env.MARKMONITOR_USERNAME!, password: process.env.MARKMONITOR_PASSWORD!,
      }),
    }, [], { retry: false });
    const cookie = login.headers.getSetCookie().find(value => value.startsWith('JSESSIONID='))?.split(';')[0];
    if (!cookie || !/^JSESSIONID=[a-zA-Z0-9._-]+$/.test(cookie)) throw new Error('Missing session');
    const session = { ...headers, Cookie: cookie };
    try {
      if (JSON.parse(await readText(login))?.responseCode !== 1000) throw new Error('Login failed');
      const row = z.object({
        responseCode: z.literal(1000), domainName: z.string(), available: z.boolean(),
        term: z.number().int().positive().optional(), price: z.unknown(), currency: z.string().optional(),
      }).parse(await json(base + 'domains/check/' + domain, { headers: session }));
      const amount = money(row.price);
      return [result(row.domainName, row.available ? 'available' : 'unavailable', 'registrar',
        'Markmonitor may infer availability from registry silence.',
        row.available && amount !== undefined ? {
          currency: row.currency ?? 'UNKNOWN', minimumRegistrationYears: row.term,
          registrationCost: row.term === 1 ? amount : undefined, reportedAmount: amount,
          note: 'Registration only. The API lists add-on services separately.',
        } : undefined)];
    } finally {
      try {
        const logout = await request(base + 'logout', { headers: session }, [], { retry: false });
        await logout.body?.cancel();
      } catch { reportPartial('Markmonitor session close could not be verified.'); }
    }
  },
});

const namesrs = defineProvider({
  id: 'namesrs', name: 'Name SRS', upstream: 'namesrs',
  credentials: ['NAMESRS_API_KEY'], batchSize: 20, concurrency: 1,
  async check(domains) {
    const api = 'https://api.domainname.systems/';
    const auth = await request(api + 'authenticate/login/', {
      headers: { Authorization: 'Bearer ' + process.env.NAMESRS_API_KEY! },
    }, [], { retry: false });
    const login = z.object({
      code: z.literal(1000), parameters: z.object({ token: z.string().min(1).regex(/^[\w.-]+$/) }),
    }).parse(JSON.parse(await readText(auth)));
    const token = login.parameters.token;
    if (token === '.' || token === '..') throw new Error('Invalid session');
    // The official sample app uses indexed multipart fields. The current spec
    // requires the session in the path and defines it as bearer authentication.
    const body = new FormData();
    domains.forEach((name, index) => body.set('domainname[' + index + ']', name));
    const data = await json(api + 'domain/searchdomain/' + token + '/', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body,
    });
    if (data?.code !== 1000) throw new Error('Search failed');
    return Object.entries(z.record(z.unknown()).parse(data.parameters)).map(([domain, entry]) => {
      const status = z.object({ status: z.enum(['available', 'unavailable']) }).safeParse(entry);
      return result(domain, status.success ? status.data.status : 'failed', 'registrar',
        'Name SRS domain search. Registry freshness unspecified.');
    });
  },
});

const nameshield = defineProvider({
  id: 'nameshield', name: 'Nameshield', upstream: 'nameshield',
  credentials: ['NAMESHIELD_TOKEN'], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 600, windowMs: 300_000 }],
  async check([domain]) {
    const response = await json('https://api.nameshield.net/registrar/v2/domains/' + domain + '/check', {
      headers: { Authorization: 'Bearer ' + process.env.NAMESHIELD_TOKEN!, 'Content-Type': 'application/json' },
    });
    const row = z.object({
      available: z.boolean(), premium: z.boolean().optional(), reserved: z.boolean().optional(),
      collision: z.boolean().optional(), dpmlExists: z.boolean().optional(), trademarkExists: z.boolean().optional(),
    });
    const { data } = z.object({ message: z.string(), data: z.union([row, z.tuple([row])]) }).parse(response);
    const flags = Array.isArray(data) ? data[0] : data;
    if (flags.reserved) return [result(domain, 'reserved', 'registrar', 'Nameshield reservation.')];
    if (flags.dpmlExists || flags.collision || flags.trademarkExists) {
      return [result(domain, 'restricted', 'registrar', 'Protection, collision or trademark claim flagged.')];
    }
    return [result(domain, !flags.available ? 'unavailable' : flags.premium ? 'premium' : 'available', 'registrar',
      flags.premium ? 'Premium registration requires the Nameshield console.' : 'Registrar check without registry timestamp.')];
  },
});

const namebay = defineProvider({
  id: 'namebay', name: 'Namebay', upstream: 'namebay',
  credentials: ['NAMEBAY_LOGIN', 'NAMEBAY_PASSWORD'], batchSize: 10,
  notes: ['Uses the documented legacy XML operation with explicit per-name status values.'],
  async check(domains) {
    const valid = domains.filter(name => name.length >= 5 && name.length <= 68);
    const excluded = domains.filter(name => !valid.includes(name))
      .map(name => result(name, 'unsupported', 'registrar', 'Outside Namebay XML name length limits.'));
    if (!valid.length) return excluded;
    const body = new XMLBuilder().build({ api: {
      authentication: { login: process.env.NAMEBAY_LOGIN!, password: process.env.NAMEBAY_PASSWORD! },
      command: { domain_check_multi: { listname: valid.join(',') } },
    } });
    const xml = await text('https://api.namebay.com/api.aspx', {
      method: 'POST', headers: { 'Content-Type': 'text/xml' }, body,
    });
    if (/<!DOCTYPE/i.test(xml)) throw new Error('Invalid Namebay response');
    const api = new XMLParser({
      ignoreAttributes: false, parseTagValue: false, processEntities: false, maxNestedTags: 12,
      isArray: tag => tag === 'name',
    }).parse(xml, true)?.api;
    if (api?.response?.result?.['@_code'] !== '200') throw new Error('Namebay check failed');
    // The multi-name documentation spells this element "domaine_chkData".
    const entries = api?.resData?.domaine_chkData?.name ?? api?.resData?.domain_chkData?.name;
    const rows = z.array(z.object({ '#text': z.string(), '@_available': z.string() })).parse(entries);
    return excluded.concat(rows.map(row => result(row['#text'],
      row['@_available'] === '1' ? 'available' : row['@_available'] === '0' ? 'unavailable' : 'failed',
      'registrar', 'Namebay XML. Some extensions use indirect registration.')));
  },
});

function lwsHeaders() {
  return { 'X-Auth-Login': process.env.LWS_AUTH_LOGIN!, 'X-Auth-Pass': process.env.LWS_AUTH_PASS! };
}
const lwsCatalog = new TtlCache<Record<string, unknown>[]>(0);
const lws = defineProvider({
  id: 'lws', name: 'LWS', upstream: 'lws', credentials: ['LWS_AUTH_LOGIN', 'LWS_AUTH_PASS'], batchSize: 1,
  async check([domain]) {
    const response = await json('https://api.lws.net/v1/domain/' + domain + '/availability', { headers: lwsHeaders() });
    const { data } = z.object({ code: z.literal(200), data: z.boolean() }).parse(response);
    return [result(domain, data ? 'available' : 'unavailable', 'registrar', 'LWS availability. No registry freshness field.')];
  },
  async estimate(tld) {
    const catalog = await lwsCatalog.getOrLoad('rates', async () => {
      const response = await json('https://api.lws.net/v1/domain/0/tlds', { headers: lwsHeaders() });
      return z.object({ code: z.literal(200), data: z.array(z.record(z.unknown())) }).parse(response).data;
    });
    const row = catalog.find(item => item.tld === '.' + tld);
    if (!row) return null;
    const years = money(row.minimum_period);
    return {
      currency: 'UNKNOWN', registrationCost: years === 1 ? money(row.price_purchase) : undefined,
      minimumRegistrationYears: years, reportedAmount: money(row.price_purchase),
      renewalCost: money(row.price_renew), transferCost: money(row.price_transfer),
      note: 'No currency field. Bundled plan discounts excluded.',
    };
  },
});

// Lexsynergy v1.10 permits POST for all GET operations. A retry would need
// a new nonce, so never automatically replay a signed request.
async function lexRead(resource: 'domains/check' | 'tlds/prices', input: object) {
  const url = 'https://api.lexsynergy.com/1.10/' + resource + '.json';
  const body = JSON.stringify(input);
  const key = process.env.LEXSYNERGY_KEY!;
  const secret = process.env.LEXSYNERGY_SECRET!;
  const nonce = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed = ['api', key, nonce, timestamp, 'POST', url, body, ''].join('\n');
  const signature = createHmac('sha256', secret).update(signed).digest('base64');
  const params = new URLSearchParams({ realm: 'api', key, nonce, timestamp, signature });
  const response = await request(url, {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', Authorization: 'lexsynergy-http-hmac ' + params },
  }, [], { retry: false });
  const raw = await readText(response);
  const stamp = response.headers.get('X-Signature-Timestamp');
  const received = Buffer.from(response.headers.get('X-Signature') ?? '', 'base64');
  const expected = createHmac('sha256', secret).update([stamp, response.status, raw].join('\n')).digest();
  if (!stamp || !/^\d+$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 10 ||
      received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new Error('Invalid Lexsynergy signature');
  }
  return z.object({ code: z.literal(200), data: z.record(z.unknown()) }).parse(JSON.parse(raw)).data;
}
const lexCatalog = new TtlCache<Record<string, unknown>>(0);
const lexsynergy = defineProvider({
  id: 'lexsynergy', name: 'Lexsynergy', upstream: 'lexsynergy',
  credentials: ['LEXSYNERGY_KEY', 'LEXSYNERGY_SECRET'], batchSize: 20,
  async check(domains) {
    const payload = await lexRead('domains/check', { name: domains });
    return Object.entries(z.record(z.unknown()).parse(payload.domains)).map(([domain, status]) =>
      result(domain, status === 'available' ? 'available' : status === 'taken' ? 'unavailable' : 'failed',
        'registrar', 'Signed Lexsynergy availability check without registry timestamp.'));
  },
  async estimate(tld) {
    const catalog = await lexCatalog.getOrLoad('rates', () => lexRead('tlds/prices', {}));
    const price = z.record(z.unknown()).parse(catalog.prices)[tld];
    if (!price) return null;
    const row = z.record(z.unknown()).parse(price);
    const terms = z.array(z.string().regex(/^\d+$/)).parse(row.registration_years).map(Number);
    const years = Math.min(...terms);
    return {
      currency: typeof catalog.currency === 'string' ? catalog.currency : 'UNKNOWN',
      registrationCost: years === 1 ? money(row.registration) : undefined, reportedAmount: money(row.registration),
      minimumRegistrationYears: years, renewalCost: money(row.renewal), transferCost: money(row.transfer),
      note: 'Catalog prices exclude optional services.',
    };
  },
});

const nowPin = { id: 'nowcn', executableEnv: 'NOWCN_MCP_PATH' } as const;
const nowcn = defineProvider({
  id: 'nowcn', name: '时代互联 Now.cn', upstream: 'nowcn',
  credentials: ['NOWCN_MCP_PATH'], batchSize: 20, quotes: true, concurrency: 1,
  notes: ['Use an audited, preinstalled nowcn-mcp executable. Only domain_check and domain_suggest are used.'],
  async check(domains) {
    return callMcp({ ...nowPin, tool: 'domain_check' }, { domains: domains.join(',') }, data => {
      const lines = z.string().max(32_768).parse(data).split(/\r?\n/);
      return lines.flatMap(line => {
        const taken = /^(\S+)\s*—\s*已注册$/.exec(line.trim());
        if (taken) return [result(taken[1], 'registered', 'registrar', 'Now.cn reports an existing registration.')];
        const row = /^(\S+)\s*—\s*可注册（(\d+(?:\.\d+)?)\s*元\/年）(溢价域名)?$/.exec(line.trim());
        if (!row) return [];
        return [result(row[1], row[3] ? 'premium' : 'available', 'registrar',
          'Now.cn annual registration rate. Minimum term and registry freshness unknown.',
          { currency: 'CNY', registrationCost: money(row[2]), premium: row[3] ? true : undefined })];
      });
    });
  },
  async suggest(query, _tlds, limit) {
    return callMcp({ ...nowPin, tool: 'domain_suggest' }, { query, limit }, data => {
      const items = z.string().max(32_768).parse(data).split(/[、\r\n]/);
      return items.flatMap(item => {
        const match = /^(\S+)（\d+(?:\.\d+)?\s*元\/年）$/.exec(item.trim());
        return match ? [match[1]] : [];
      });
    });
  },
});

async function bnamedRead(command: 'check' | 'TLD', query: Record<string, string>) {
  const xml = await text('https://api.bnamed.net/API', {
    method: 'POST', body: new URLSearchParams({
      UID: process.env.BNAMED_UID!, Key: process.env.BNAMED_KEY!, command, ...query,
    }),
  });
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Invalid bNamed response');
  const api = new XMLParser({ parseTagValue: false, processEntities: false, maxNestedTags: 14 }).parse(xml, true)?.API;
  return z.object({
    Command: z.literal(command), ErrorCode: z.literal('0'), Done: z.literal('True'), Result: z.record(z.unknown()),
  }).parse(api).Result;
}

// The check examples use decimal points. TLD prices use decimal commas.
function bnamedPrice(value: unknown) {
  return money(typeof value === 'string' && /^\d+,\d{2}$/.test(value) ? value.replace(',', '.') : value);
}

const bnamed = defineProvider({
  id: 'bnamed', name: 'bNamed', upstream: 'bnamed',
  credentials: ['BNAMED_UID', 'BNAMED_KEY'], batchSize: 75, quotes: true,
  async check(domains) {
    const payload = await bnamedRead('check', { DomainList: domains.join(',') });
    return Object.entries(payload).flatMap(([key, entry]) => {
      if (!/^Name\d+$/.test(key)) return [];
      const row = z.record(z.unknown()).safeParse(entry);
      if (!row.success) return [];
      const item = row.data;
      if (typeof item.SLD !== 'string' || typeof item.TLD !== 'string') return [];
      const domain = item.SLD + '.' + item.TLD;
      const code = item.AvailabilityCode;
      if (code === '-1') return [result(domain, 'unsupported', 'registrar', 'bNamed IDN error.')];
      if (code === '2') return [result(domain, 'unknown', 'registrar', 'bNamed could not determine availability.')];
      const status = code === '0' ? 'available' : code === '10' ? 'premium'
        : code === '1' || code === '11' ? 'unavailable' : 'failed';
      return [result(domain, status, 'registrar', 'bNamed availability code. Registry freshness unspecified.',
        code === '10' || code === '11' ? {
          premium: true, currency: typeof item.PremiumCurrency === 'string' ? item.PremiumCurrency : 'UNKNOWN',
          reportedAmount: code === '10' ? bnamedPrice(item.PremiumPriceNew) : undefined,
          transferCost: code === '11' ? bnamedPrice(item.PremiumPriceTransfer) : undefined,
          renewalTermCost: bnamedPrice(item.PremiumPriceExtend),
          note: 'Premium pricing. The check does not give a term.',
        } : undefined)];
    });
  },
  async estimate(tld) {
    const payload = await bnamedRead('TLD', { tld });
    const { TLD1: row } = z.object({ TLD1: z.object({
      TLD: z.string(), Registration_Period: z.string().optional(), Prices: z.record(z.unknown()),
    }) }).parse(payload.TLDs);
    if (row.TLD.toLowerCase() !== tld) return null;
    const terms = row.Registration_Period;
    const years = terms && /^[1-9]\d*(?:,[1-9]\d*)*$/.test(terms) ? Math.min(...terms.split(',').map(Number)) : undefined;
    const price = row.Prices;
    return {
      currency: typeof price.Currency === 'string' ? price.Currency : 'UNKNOWN',
      minimumRegistrationYears: years, registrationCost: years === 1 ? bnamedPrice(price.PriceNew) : undefined,
      reportedAmount: bnamedPrice(price.PriceNew), renewalTermCost: bnamedPrice(price.PriceExtend),
      transferCost: bnamedPrice(price.PriceTransfer),
      note: 'Reseller catalog. Local presence and other optional services excluded.',
    };
  },
});

export const providers: SearchProvider[] = [markmonitor, namesrs, nameshield, namebay, lws, lexsynergy, nowcn, bnamed];
