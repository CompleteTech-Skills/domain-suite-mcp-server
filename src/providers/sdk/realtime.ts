import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, spendRequest, text } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

const host = 'is.yoursrs.com';

// The HTTP pool cannot see starts on the TCP endpoint. Throttle both
// reseller operations together even when all they share is the account.
let nextRequest = 0;
async function pace() {
  const now = Date.now();
  const delay = Math.max(nextRequest - now, 0);
  nextRequest = now + delay + 1000;
  if (delay) await sleep(delay);
}

// Read one line at a time. Stop consuming the plaintext stream before
// beginning TLS. No authentication is permitted until the upgrade succeeds.
async function line(socket: net.Socket, signal: AbortSignal): Promise<string | undefined> {
  let data = '';
  while (data.length < 4096) {
    const octet = socket.read(1);
    if (!octet) {
      if (socket.destroyed || socket.readableEnded) return undefined;
      await once(socket, 'readable', { signal });
      continue;
    }
    if (octet[0] === 10) return data.trimEnd();
    data += String.fromCharCode(octet[0]);
  }
  throw new Error('Incomplete IsProxy reply');
}

async function send(socket: net.Socket, command: string, expected: RegExp, signal: AbortSignal) {
  socket.write(command + '\r\n');
  if (!expected.test(await line(socket, signal) ?? '')) throw new Error('Unexpected IsProxy response');
}

function classify(value: string): CheckResult | undefined {
  const parts = /^([a-z0-9.-]+) (available|not available|invalid domain|error)(?: \((.*)\))?$/i.exec(value);
  if (!parts) return;
  const [, domain, rawStatus, detail] = parts;
  const status = rawStatus.toLowerCase();
  const premium = /^type=premium,price=(\d+(?:\.\d+)?),currency=([a-z]{3})$/i.exec(detail);
  if (status === 'available' && detail && !premium) return;
  const state = status === 'available' ? premium ? 'premium' : 'available' :
    status === 'not available' ? 'unavailable' : status === 'invalid domain' ? 'unsupported' : 'failed';
  return result(domain, state, 'registrar', 'Realtime Register IsProxy response. Registry freshness unspecified.',
    premium ? { premium: true, reportedAmount: money(premium[1]), currency: premium[2],
      unit: 'IsProxy amount, scale and term unspecified' } : undefined);
}

async function isCheck(domains: string[]) {
  const token = process.env.REALTIME_REGISTER_API_KEY!;
  if (!token || /[\s\x00-\x1f\x7f]/.test(token)) throw new Error('Invalid API key');
  const names = domains.map(normalizeDomain);
  await pace();
  spendRequest();
  // The provider advises sequential bulk sessions, separated by at least 1 s.
  const raw = net.createConnection({ host, port: 2001 });
  let secure: tls.TLSSocket | undefined;
  const deadline = AbortSignal.timeout(7000);
  try {
    await once(raw, 'connect', { signal: deadline });
    await send(raw, 'STARTTLS', /^100 OK$/i, deadline);
    secure = tls.connect({ socket: raw, servername: host, minVersion: 'TLSv1.2', rejectUnauthorized: true });
    await once(secure, 'secureConnect', { signal: deadline });
    if (!secure.authorized) throw new Error('IsProxy certificate verification failed');
    await send(secure, 'LOGIN ' + token, /^100 Login ok$/i, deadline);
    await send(secure, 'ENABLE premium', /^100 OK$/i, deadline);
    secure.write(names.map(domain => 'IS ' + domain + '\r\n').join('') + 'QUIT\r\n');
    const checks: CheckResult[] = [];
    for (let i = 0; i < names.length; i++) {
      const response = await line(secure, deadline);
      if (!response) break;
      const row = classify(response);
      if (row) checks.push(row);
    }
    return checks;
  } finally {
    secure?.destroy();
    raw.destroy();
  }
}

const price = z.object({
  product: z.string(), action: z.string(), currency: z.string().regex(/^[A-Z]{3}$/),
  price: z.number().int().nonnegative().safe(),
});
const catalog = z.object({ prices: price.array(), promos: price.extend({ active: z.boolean(),
  fromDate: z.string(), endDate: z.string() }).array().default([]) });
const current = new TtlCache<z.infer<typeof catalog>>(0);

export const isProxy = defineProvider({
  id: 'realtime-register', name: 'Realtime Register', upstream: 'realtime-register',
  credentials: ['REALTIME_REGISTER_API_KEY'], optional: ['REALTIME_REGISTER_CUSTOMER'],
  batchSize: 10, quotes: true, concurrency: 1, maxRequests: 2, minIntervalMs: 1000,
  notes: ['Use only for proportionate reseller checks, never drop catching. Account prices need REALTIME_REGISTER_CUSTOMER.'],
  check: isCheck,
  async estimate(tld) {
    const customer = process.env.REALTIME_REGISTER_CUSTOMER;
    if (!customer || !/^[a-z0-9@._-]{3,40}$/i.test(customer)) return null;
    const data = await current.getOrLoad(customer, async () => {
      await pace();
      return catalog.parse(await json('https://api.yoursrs.com/v2/customers/' + customer + '/pricelist',
        { headers: { Authorization: 'ApiKey ' + process.env.REALTIME_REGISTER_API_KEY! } }));
    });
    const charges = data.prices.filter(row => row.product === '.' + tld);
    const registration = charges.find(row => row.action === 'register');
    if (!registration) return null;
    const cost = (action: string) => {
      const row = charges.find(item => item.action === action && item.currency === registration.currency);
      return row && row.price / 100;
    };
    const promos = data.promos.filter(row => row.action === 'register' && row.product === '.' + tld &&
      row.active && row.currency === registration.currency &&
      Date.parse(row.fromDate) <= Date.now() && Date.parse(row.endDate) > Date.now());
    return { currency: registration.currency, reportedAmount: registration.price / 100,
      renewalTermCost: cost('renew'), transferCost: cost('transfer'), note: 'Account catalog. Term unspecified.',
      promotion: promos.length === 1 ? 'Active registration promotion ' + promos[0].price / 100 +
        ' ' + registration.currency + ' through ' + new Date(promos[0].endDate).toISOString() : undefined };
  },
});

const event = z.object({ action: z.enum(['domain_status', 'suggestion', 'done']),
  data: z.object({ domain_name: z.string(), suffix: z.string(), status: z.number().int().min(0).max(5),
    type: z.string().optional(), price: z.number().int().nonnegative().safe().optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional() }).optional() });

// The documented middleware route streams successive JSON messages. A raw
// network chunk need not coincide with a complete message.
async function action(operation: 'check' | 'suggest', input: string) {
  const body = await text('https://adac.api.yoursrs.com/action', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: process.env.REALTIME_ADAC_KEY!, action: operation, data: { input } }),
  });
  const events = body.trim().split(/\r?\n/).map(line => event.parse(JSON.parse(line)));
  return events.filter(e => e.action === (operation === 'check' ? 'domain_status' : 'suggestion'))
    .flatMap(e => {
      if (!e.data) return [];
      const name = e.data.domain_name;
      const suffix = e.data.suffix.toLowerCase().replace(/^\./, '');
      const domain = normalizeDomain(name.includes('.') ? name : name + '.' + suffix);
      if (splitDomain(domain).tld !== suffix) return [];
      return [{ ...e.data, domain }];
    });
}

export const adac = defineProvider({
  id: 'realtime-adac', name: 'Realtime Register ADAC', upstream: 'realtime-register',
  credentials: ['REALTIME_ADAC_KEY'], batchSize: 1, quotes: true, minIntervalMs: 1000, concurrency: 1,
  notes: ['ADAC can send naming input to the suggestion engines enabled in the reseller dashboard.'],
  async check([domain]) {
    const events = await action('check', domain);
    return events.filter(item => item.status !== 0).map(item => {
      const premium = item.type === 'premium';
      const state = item.status === 1 ? premium ? 'premium' : 'available' :
        item.status === 2 ? 'unavailable' : item.status === 3 ? 'unsupported' :
          item.status === 4 ? 'failed' : 'unknown';
      return result(item.domain, state, 'registrar', 'ADAC check. Registry freshness unspecified.',
        premium && item.currency && item.price !== undefined ?
          { currency: item.currency, reportedAmount: item.price / 100, premium, note: 'Term unspecified.' } : undefined);
    });
  },
  async suggest(query, tlds, limit) {
    return (await action('suggest', query))
      .filter(row => row.status === 1 && tlds.includes(splitDomain(row.domain).tld))
      .map(row => row.domain).slice(0, limit);
  },
});
