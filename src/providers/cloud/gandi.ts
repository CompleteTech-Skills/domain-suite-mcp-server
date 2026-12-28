import { setTimeout as sleep } from 'node:timers/promises';
import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { normalizeDomain } from '../../domain-utils.js';
import { json, text } from '../../http.js';
import type { AvailabilityStatus, Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

const statuses = new Map<string, AvailabilityStatus>([
  ['available', 'available'], ['available_reserved', 'reserved'], ['available_preorder', 'restricted'],
  ['unavailable', 'unavailable'], ['unavailable_premium', 'unavailable'], ['unavailable_restricted', 'restricted'],
  ['reserved_corporate', 'restricted'], ['error_eoi', 'restricted'], ['error_invalid', 'unsupported'],
  ['pending', 'unknown'], ['unknown', 'unknown'],
]);

function checked(name: string, value: unknown, quote?: Price) {
  const status = typeof value === 'string' ? statuses.get(value) : undefined;
  if (!status) return result(name, 'failed', 'registry', 'Gandi availability check failed');
  if (status !== 'available') return result(name, status, 'registry', String(value));
  return result(name, quote?.premium ? 'premium' : 'available', 'registry', 'Gandi registration check', quote);
}

interface Rate {
  duration_unit?: string;
  min_duration?: number;
  price_after_taxes?: number;
  type?: string;
  discount?: boolean;
  normal_price_after_taxes?: number;
}

// Prices are unit rates for duration intervals. Multiple rates at the same
// minimum can reflect different registration phases. Never choose by position.
function price(currency: unknown, rates?: Rate[], renewal?: Rate[], transfer?: Rate[]): Price | undefined {
  if (!Array.isArray(rates) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return;
  const annual = rates.filter(row => row?.duration_unit === 'y' &&
    Number.isSafeInteger(row.min_duration) && row.min_duration! > 0);
  const years = annual.reduce((min, row) => Math.min(min, row.min_duration!), Infinity);
  const initial = annual.filter(row => row.min_duration === years);
  const row = initial[0];
  const amount = money(row?.price_after_taxes);
  if (initial.length !== 1 || amount === undefined) return;
  const oneYear = (rows?: Rate[]) => {
    const applicable = Array.isArray(rows) ? rows.filter(unit => unit?.duration_unit === 'y' && unit.min_duration === 1) : [];
    return applicable.length === 1 ? money(applicable[0].price_after_taxes) : undefined;
  };
  const standard = money(row.normal_price_after_taxes);
  return {
    currency, registrationCost: amount, minimumRegistrationYears: years,
    transferCost: oneYear(transfer), renewalCost: oneYear(renewal),
    premium: row.type === 'premium' ? true : undefined,
    promotion: row.discount ? (standard === undefined ? 'Discounted' : `Discounted from ${standard} ${currency}`) : undefined,
  };
}

interface Product {
  name: string;
  process?: string;
  status?: string;
  prices?: Rate[];
}

export const gandi = defineProvider({
  id: 'gandi', name: 'Gandi Domain API', upstream: 'gandi', credentials: ['GANDI_TOKEN'],
  batchSize: 1, quotes: true, notes: ['Use an organization personal access token. V5 returns tax-inclusive prices.'],
  async check([domain]) {
    const params = new URLSearchParams({ name: domain });
    params.append('processes', 'create');
    params.append('processes', 'transfer');
    const data = await json(`https://api.gandi.net/v5/domain/check?${params}`, {
      headers: { authorization: `Bearer ${process.env.GANDI_TOKEN}` },
    });
    const products: unknown = data?.products;
    if (!Array.isArray(products)) throw new Error('Invalid Gandi check');
    const matching: Product[] = products.filter(item => {
      try { return normalizeDomain(item.name) === domain; } catch { return false; }
    });
    const rows = (process: string) => matching.find(item => item.process === process)?.prices;
    return matching.filter(item => item.process === 'create').map(item => {
      const quote = price(data.currency, item.prices, rows('renew'), rows('transfer'));
      if (quote) quote.note = 'Gandi price after taxes for the active rate grid';
      const entry = checked(item.name, item.status, quote);
      if (entry.status === 'available' && Array.isArray(item.prices) && item.prices.some(rate => rate?.type === 'premium')) {
        entry.status = 'premium';
      }
      return entry;
    });
  },
});

// Existing holders of Gandi's legacy key can check multiple names, which the
// v5 GET contract cannot do. Decode only XML-RPC values used by price.list.
const rpcParser = new XMLParser({ parseTagValue: false, processEntities: false, isArray: name => name === 'member' });
const rpcBuilder = new XMLBuilder({});
type RpcValue = {
  string?: string; int?: string; i4?: string; double?: string; boolean?: string;
  array?: { data: { value?: RpcValue | RpcValue[] } };
  struct?: { member: { name: string; value: RpcValue }[] };
};

function readValue(value: RpcValue, depth = 0): unknown {
  if (depth > 16) throw new Error('Unexpected XML-RPC depth');
  if (value?.array) {
    const entries = value.array.data?.value;
    if (!entries) return [];
    return (Array.isArray(entries) ? entries : [entries]).map(v => readValue(v, depth + 1));
  }
  if (value?.struct) {
    const fields = Object.create(null);
    for (const item of value.struct.member ?? []) {
      if (typeof item.name !== 'string' || Object.hasOwn(fields, item.name)) throw new Error('Invalid XML-RPC member');
      fields[item.name] = readValue(item.value, depth + 1);
    }
    return fields;
  }
  if (value?.boolean !== undefined) return value.boolean === '1';
  return value?.string ?? money(value?.int ?? value?.i4 ?? value?.double);
}

interface RpcRate {
  currency?: string; price?: number; price_type?: string; duration_unit?: string;
  min_duration?: number; special_op?: boolean;
}
interface RpcRow {
  extension: string; available?: string; errors?: unknown[];
  prices?: { action?: { name?: string }; unit_price?: RpcRate[] }[];
}

async function rpc(names: string[]): Promise<RpcRow[]> {
  const member = (name: string, items: string[]) => ({
    name, value: { array: { data: { value: items.map(string => ({ string })) } } },
  });
  const body = rpcBuilder.build({ methodCall: {
    methodName: 'domain.price.list',
    params: { param: [
      { value: { string: process.env.GANDI_RPC_KEY! } },
      { value: { struct: { member: [member('tlds', names), member('action', ['create', 'renew'])] } } },
    ] },
  } });
  const xml = await text('https://rpc.gandi.net/xmlrpc/', {
    method: 'POST', headers: { 'content-type': 'text/xml' }, body,
  });
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid XML-RPC response');
  const response = rpcParser.parse(xml)?.methodResponse;
  if (!response || response.fault) throw new Error('Gandi XML-RPC failure');
  const rows = readValue(response.params?.param?.value);
  if (!Array.isArray(rows)) throw new Error('Invalid Gandi price list');
  return rows.filter(row => typeof row?.extension === 'string');
}

function rpcQuote(row: RpcRow): Price | undefined {
  if (!Array.isArray(row.prices)) return;
  const units = (action: string) => row.prices!.find(p => p?.action?.name === action)?.unit_price;
  const currency = units('create')?.[0]?.currency;
  const convert = (action: string) => units(action)?.filter(unit => unit?.currency === currency).map(unit => ({
    duration_unit: unit.duration_unit, min_duration: unit.min_duration, price_after_taxes: unit.price,
    discount: unit.special_op, type: unit.price_type,
  }));
  const quote = price(currency, convert('create'), convert('renew'));
  if (quote) quote.note = 'Gandi XML-RPC unit rates. Tax inclusion unspecified.';
  return quote;
}

export const gandiRpc = defineProvider({
  id: 'gandi-rpc', name: 'Gandi XML-RPC', upstream: 'gandi', credentials: ['GANDI_RPC_KEY'],
  batchSize: 20, minIntervalMs: 75, quotes: true,
  notes: ['Legacy API key holders only. Same registrar as Gandi v5. Local batch cap of 20.'],
  async check(domains) {
    let rows = await rpc(domains);
    const pending = rows.filter(row => row.available === 'pending' && domains.includes(row.extension));
    if (pending.length) {
      // Gandi's operation is asynchronous. Poll once within the request budget.
      await sleep(700);
      try {
        const retries = await rpc(pending.map(row => row.extension));
        rows = rows.filter(row => !pending.includes(row)).concat(retries);
      } catch {
        // Preserve the non-pending records if the poll was throttled or failed.
        for (const row of pending) row.available = 'error_timeout';
      }
    }
    return rows.map(row => checked(row.extension, row.errors?.length ? undefined : row.available, rpcQuote(row)));
  },
  async estimate(tld) {
    const entry = (await rpc([tld])).find(row => row.extension.toLowerCase().replace(/^\./, '') === tld);
    return entry && !entry.errors?.length ? rpcQuote(entry) ?? null : null;
  },
});
