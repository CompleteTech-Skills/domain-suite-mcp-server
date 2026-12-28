import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { callMcp } from './client.js';
import { candidates } from './names.js';

const groups = ['available', 'taken', 'noInfo', 'aftermarket'] as const;
const names = z.array(z.string()).max(250);
const grouped = z.object({ available: names, taken: names, noInfo: names, aftermarket: names });
const codes = z.array(z.number().int().min(0).max(3)).max(250);
const aligned = z.object({ domains: names, statuses: codes.optional(), status: codes.optional() });

function classify(domain: string, code: typeof groups[number]): CheckResult {
  switch (code) {
    case 'taken':
      return result(domain, 'unavailable', 'indexed', 'Reported taken or otherwise unavailable.');
    case 'aftermarket':
      return result(domain, 'unavailable', 'indexed', 'Aftermarket inventory, separate from new registrations.');
    case 'available':
      return result(domain, 'unknown', 'indexed', 'Appears available. Verify with a registrar.');
    case 'noInfo':
      return result(domain, 'unknown', 'indexed', 'No conclusive availability information.');
  }
}

// The official MCP groups results by status. The underlying HTTP API returns
// parallel arrays in response order, which can differ from the request order.
async function lookup(domains: string[]) {
  if (process.env.DNR_MCP_SCRIPT?.trim()) {
    return callMcp({ id: 'dnr', scriptEnv: 'DNR_MCP_SCRIPT', tool: 'search_domains' }, { domains }, data => {
      const rows = grouped.parse(data);
      return groups.flatMap(code => rows[code].map(domain => ({domain, code})));
    });
  }
  const rows = aligned.parse(await json('https://domainnameregistration.com/availability/bulk-check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ domains }),
  }));
  const statuses = rows.statuses ?? rows.status;
  if (!statuses || statuses.length !== rows.domains.length) throw new Error('Mismatched availability rows');
  return rows.domains.map((domain, i) => ({domain, code: groups[statuses[i]]}));
}

export const dnr = defineProvider({
  id: 'dnr', name: 'Domainnameregistration.com', upstream: 'dnr',
  credentials: [], optional: ['DNR_MCP_SCRIPT'], batchSize: 250, cacheMs: 60_000, minIntervalMs: 1000, concurrency: 1,
  notes: ['Shared public capacity. Use sequential batches. DNR_MCP_SCRIPT selects the official local MCP instead of REST.'],
  async check(domains) {
    return (await lookup(domains)).map(row => classify(row.domain, row.code));
  },
  async resale(query, tlds, limit) {
    const names = candidates(query, tlds, limit);
    if (!names.length) return [];
    return (await lookup(names)).filter(r => r.code === 'aftermarket' && names.includes(normalizeDomain(r.domain)))
      .map(r => ({domain: r.domain, kind: 'aftermarket'}));
  },
});
