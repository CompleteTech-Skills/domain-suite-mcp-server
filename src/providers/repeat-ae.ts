import { generateBaseNames, splitDomain } from '../domain-utils.js';
import { json } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { currency, years } from './resellers/common.js';

// @feather-it/partner-sdk 1.0.0 wraps each resource in ApiResponse<T>.
async function letoData(resource: string) {
  const reply = await json('https://api.leto.kr/api/v1/' + resource, {
    headers: {
      'X-Tenant-ID': process.env.LETO_TENANT_ID!,
      'X-Service-Token': process.env.LETO_SERVICE_TOKEN!,
      'Content-Type': 'application/json',
    },
  });
  if (reply?.success !== true || !reply.data || typeof reply.data !== 'object' || Array.isArray(reply.data)) {
    throw new Error('Invalid LETO response');
  }
  return reply.data;
}

const leto = defineProvider({
  id: 'leto', name: 'LETO Partner', upstream: 'leto', credentials: ['LETO_TENANT_ID', 'LETO_SERVICE_TOKEN'],
  batchSize: 1, quotes: true, bulk: false,
  notes: ['Partner access only. Registry freshness, price units and billed periods are unspecified.'],
  async check([domain]) {
    const row = await letoData('domains/check?' + new URLSearchParams({ domain }));
    if (typeof row.domain !== 'string' || typeof row.available !== 'boolean') throw new Error('Invalid LETO check');
    const amount = row.available ? money(row.price) : undefined;
    return [result(row.domain, row.available ? 'available' : 'unavailable', 'registrar',
      'LETO partner check. Registry freshness is unspecified.', amount === undefined ? undefined : {
        currency: currency(row.currency), reportedAmount: amount, unit: 'unknown',
        note: 'Name-specific price. Unit and billed period unspecified.',
      })];
  },
  async estimate(tld) {
    const row = await letoData('tlds/' + encodeURIComponent(tld));
    if (typeof row.tld !== 'string' || row.tld.toLowerCase() !== tld) throw new Error('LETO suffix mismatch');
    const reportedAmount = money(row.prices?.registration);
    if (reportedAmount === undefined) return null;
    const min = row.rules?.registration?.min;
    return {
      reportedAmount, unit: 'unknown', currency: currency(row.currency),
      minimumRegistrationYears: years(min) ? min : undefined,
      renewalTermCost: money(row.prices?.renewal), transferCost: money(row.prices?.transfer),
      note: 'LETO TLD catalog. Minimum term does not establish the billed period or price unit.',
    };
  },
});

// Alantron AA-00201 and AA-00227. Only a brief-sharing request can opt in
// to the vendor's same-label alternative extensions.
async function alantronRows(domain: string, alternatives: boolean) {
  const { sld, tld } = splitDomain(domain);
  const params = new URLSearchParams({
    type: 'checkavailability', resellerno: process.env.ALANTRON_RESELLER_NO!,
    resellerpwd: process.env.ALANTRON_API_PASSWORD!, lang: 'en', responsetype: 'json',
    domain: sld, tld, extratlds: alternatives ? 'yes' : 'no',
  });
  const rows = await json('https://api.alantron.com/action.json?' + params);
  if (!rows || typeof rows !== 'object' || Array.isArray(rows) || 'status' in rows) {
    throw new Error('Invalid Alantron response');
  }
  return Object.entries(rows).map(([name, row]) => {
    const status = row && typeof row === 'object' && 'status' in row ? row.status : undefined;
    return result(name, status === 'available' ? 'available' : status === 'taken' ? 'unavailable' : 'failed',
      'registrar', 'Alantron registrar check. Registry freshness is unspecified.');
  });
}

const alantron = defineProvider({
  id: 'alantron', name: 'Alantron', upstream: 'alantron',
  credentials: ['ALANTRON_RESELLER_NO', 'ALANTRON_API_PASSWORD'],
  batchSize: 1, bulk: false, concurrency: 1, maxRequests: 2,
  notes: ['Allowlist the source IP. Keep URLs private. Three bad passwords trigger a ten-minute IP block.',
    'Two calls per tool request. Suggestions check alternative extensions for one generated label.'],
  check: ([domain]) => alantronRows(domain, false),
  async suggest(query, tlds, limit) {
    const [seed] = generateBaseNames(query, 1);
    if (!seed || tlds.length < 2) return [];
    const rows = await alantronRows(seed + '.' + tlds[0], true);
    return rows.filter(row => {
      if (row.status !== 'available') return false;
      try {
        const { sld, tld } = splitDomain(row.domain);
        return sld === seed && tlds.includes(tld);
      } catch { return false; }
    }).slice(0, limit).map(row => row.domain);
  },
});

export const providers: SearchProvider[] = [alantron, leto];
