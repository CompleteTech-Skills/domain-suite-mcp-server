import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { normalizeDomain } from '../domain-utils.js';
import { json, ProviderError, text } from '../http.js';
import type { AvailabilityStatus } from '../types.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';
import { synergy } from './icann-sz/synergy.js';
import { webnic } from './icann-sz/webnic.js';
import { volcengine } from './icann-sz/volcengine.js';
import { hostingUkraine, xserver } from './icann-sz/retail.js';

const variomedia = defineProvider({
  id: 'variomedia', name: 'Variomedia', upstream: 'variomedia',
  credentials: ['VARIOMEDIA_TOKEN'], batchSize: 10, concurrency: 1,
  async check(domains) {
    const payload = await json('https://api.variomedia.de/domain-availability/' + domains.join(','), {
      headers: { Authorization: 'token ' + process.env.VARIOMEDIA_TOKEN, Accept: 'application/vnd.variomedia.v1+json' },
    });
    if (payload?.errors || !Array.isArray(payload?.data)) throw new Error('Invalid Variomedia response');
    return payload.data.flatMap((entry: unknown) => {
      const parsed = z.object({
        type: z.literal('domain-availability'), id: z.string(),
        attributes: z.object({ name_ace: z.string(), available: z.boolean().nullable(), error: z.unknown() }),
      }).safeParse(entry);
      if (!parsed.success) return [];
      const { id, attributes } = parsed.data;
      const domain = attributes.name_ace;
      if (normalizeDomain(id) !== normalizeDomain(domain) || attributes.error || attributes.available === null) {
        return [result(domain, 'failed', 'registry', 'Invalid or inconclusive Variomedia response')];
      }
      return [result(domain, attributes.available ? 'available' : 'unavailable', 'registry', 'Variomedia registry check')];
    });
  },
});

const wedosCodes = new Map<number, AvailabilityStatus>([
  [1000, 'available'], [2201, 'unsupported'], [2202, 'unsupported'],
  [3201, 'registered'], [3202, 'unavailable'], [3203, 'unavailable'],
  [3204, 'restricted'], [3205, 'reserved'], [3206, 'restricted'],
  [3268, 'restricted'], [3269, 'restricted'], [3270, 'restricted'],
]);
const wedos = defineProvider({
  id: 'wedos', name: 'WEDOS WAPI', upstream: 'wedos', credentials: ['WEDOS_USER', 'WEDOS_WAPI_PASSWORD'],
  batchSize: 12, rateLimits: [{ units: 'requests', limit: 100, windowMs: 3_600_000 }],
  notes: ['Requires a WAPI password and allowed IP. Availability requests share an account-wide hourly limit.'],
  async check(domains) {
    const user = process.env.WEDOS_USER!;
    const inner = createHash('sha1').update(process.env.WEDOS_WAPI_PASSWORD!).digest('hex');
    const hour = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Prague', hour: '2-digit', hourCycle: 'h23',
    }).format(new Date());
    const auth = createHash('sha256').update(user + inner + hour).digest('hex');
    const clTRID = randomUUID();
    const command = 'domain-check';
    const body = new URLSearchParams({ request: JSON.stringify({ request: {
      command, user, clTRID, auth, data: { name: domains.join(',') },
    } }) });
    if (body.toString().length > 4096) throw new ProviderError('WAPI request exceeds 4 KB');
    const { response } = await json('https://api.wedos.com/wapi/json', { method: 'POST', body });
    if (response?.clTRID !== clTRID || response.command !== command) throw new Error('Unexpected WAPI transaction');
    if ([2006, 2250].includes(response.code)) throw new ProviderError('WAPI hourly limit', 429, 3600);
    if (domains.length > 1 && response.code !== 1000) throw new Error('Unsuccessful WAPI batch');
    const seconds = z.union([z.string().regex(/^\d{1,10}$/), z.number().int().nonnegative().max(9_999_999_999)])
      .optional().parse(response.timestamp);
    const checkedAt = seconds === undefined ? undefined : new Date(Number(seconds) * 1000).toISOString();
    // In a batch the envelope's success code says nothing about individual names.
    const rows = domains.length === 1 ? [{ name: response.data?.name, code: response.code }] : response.data;
    return z.array(z.unknown()).parse(rows).flatMap(row => {
      const parsed = z.object({ name: z.string(), code: z.number().int() }).safeParse(row);
      if (!parsed.success) return [];
      const { code, name } = parsed.data;
      return [{ ...result(name, wedosCodes.get(code) ?? 'failed', 'registry', 'WAPI domain-check code ' + code), checkedAt }];
    });
  },
});

const regtime = defineProvider({
  id: 'webnames-ru', name: 'Webnames.ru (RegTime)', upstream: 'regtime',
  credentials: ['WEBNAMES_RU_USERNAME', 'WEBNAMES_RU_PASSWORD'], batchSize: 50, quotes: true,
  concurrency: 1, rateLimits: [{ units: 'requests', limit: 60, windowMs: 1_800_000 }],
  notes: ['RegTimeSRS account. No concurrent requests from the same user. ASCII-only integration.'],
  async check(domains) {
    const username = process.env.WEBNAMES_RU_USERNAME!;
    if (username.toLowerCase() === 'test') throw new ProviderError('RegTime test credentials are unsupported');
    const body = new URLSearchParams({
      thisPage: 'pispCheckDomain', username, password: process.env.WEBNAMES_RU_PASSWORD!,
      interface_revision: '0', interface_lang: 'en', utf8: '1', price: '1',
    });
    const records: CheckResult[] = [];
    const names = domains.filter(name => name.length <= 67 && !/(^|\.)xn--/.test(name));
    for (const name of domains) {
      if (!names.includes(name)) records.push(result(name, 'unsupported', 'registrar', 'RegTime requires a short ASCII name'));
    }
    if (!names.length) return records;
    names.forEach((name, index) => body.set('domain_name' + (index || ''), name));
    const reply = await text('https://www.webnames.ru:81/RegTimeSRS.pl', {
      method: 'POST', body, headers: { Connection: 'close' },
    });
    for (const line of reply.split(/\r?\n/)) {
      const row = /^Success:\s+(\S+) is (Available|Unavailable)(?:\.\s+Price: (\d+(?:\.\d+)?) RUR\/year)?$/i.exec(line.trim());
      if (!row) continue;
      const [, domain, status, rubles] = row;
      const available = status.toLowerCase() === 'available';
      records.push(result(domain, available ? 'available' : 'unavailable', 'registrar',
        'RegTime partner availability check. Registry freshness unspecified.', available && rubles ? {
          currency: 'RUB', registrationCost: Number(rubles), note: 'Annual registration rate, labeled RUR/year by RegTime.',
        } : undefined));
    }
    return records;
  },
});

const spacelama = defineProvider({
  id: 'spacelama', name: 'SpaceLama', upstream: 'spacelama', credentials: ['SPACELAMA_API_KEY'],
  batchSize: 32, quotes: true, concurrency: 1, minIntervalMs: 1000,
  notes: ['Punycode not accepted. One request per second per API key. Prices are in account currency.'],
  async check(domains) {
    const names = domains.filter(name => !/(^|\.)xn--/.test(name));
    const records = domains.filter(name => !names.includes(name)).map(name =>
      result(name, 'unsupported', 'registrar', 'SpaceLama rejects Punycode'));
    if (!names.length) return records;
    const data = await json('https://spacelama.com/modules/addons/public_api/api/index.php?path=/domains/bulk_check', {
      method: 'POST', headers: { Authorization: 'Bearer ' + process.env.SPACELAMA_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains: names }),
    });
    if (data?.success !== true || !Array.isArray(data.results)) throw new Error('Invalid SpaceLama response');
    for (const row of data.results) {
      const parsed = z.object({
        domain: z.string(), available: z.boolean(), premium: z.boolean(),
        pricing: z.object({
          currency: z.string(), register: z.record(z.unknown()), renew: z.record(z.unknown()).optional(),
        }).nullish(),
      }).safeParse(row);
      if (!parsed.success) continue;
      const { domain, available, premium, pricing } = parsed.data;
      const firstYear = money(pricing?.register['1']);
      records.push(result(domain, available ? premium ? 'premium' : 'available' : 'unavailable',
        'registrar', 'SpaceLama bulk check. Registry freshness unspecified.',
        available && pricing && firstYear !== undefined ? {
          currency: pricing.currency, registrationCost: firstYear, renewalCost: money(pricing.renew?.['1']), premium,
        } : undefined));
    }
    return records;
  },
});

export const providers: SearchProvider[] = [
  variomedia, wedos, regtime, synergy, webnic, volcengine, hostingUkraine, xserver,
  spacelama,
];
