import { normalizeDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { bearer, date, list, object, rows, type Row } from './rows.js';

const registrarBase = 'https://www.atom.com/api/registrar/v1';
const mcp = 'https://mcp.atom.com/mcp';

function availability(row: Row, domain: string): CheckResult {
  const note = 'Atom registrar check. Registry freshness not specified.';
  if (row.status === 'unavailable' && row.availability === 0) {
    return result(domain, 'unavailable', 'registrar', note);
  }
  if (row.status === 'unknown' && row.availability === -1) {
    return result(domain, 'unknown', 'registrar', note);
  }
  if (row.status !== 'available' || row.availability !== 1) {
    return result(domain, 'failed', 'registrar', 'Missing or inconsistent Atom availability.');
  }
  const price = row.domain_price;
  if (!object(price)) return result(domain, 'available', 'registrar', note);
  const term = money(price.registration_length);
  const premium = typeof price.is_premium === 'boolean' ? price.is_premium : undefined;
  const registrationCost = money(price.unit_price);
  const totalInitialCost = money(price.total);
  // Atom gives a yearly unit price and VAT-inclusive total. Do not add VAT
  // or ICANN fees a second time, or estimate the first year from a total.
  return result(domain, premium ? 'premium' : 'available', 'registrar', note, {
    premium, currency: 'USD', registrationCost, renewalCost: money(price.renewal_price),
    minimumRegistrationYears: term && term <= 10 && Number.isInteger(term) ? term : undefined,
    mandatoryFees: money(price.icann_fee), totalInitialCost,
    feesIncluded: totalInitialCost === undefined ? undefined : true,
    note: 'Unit price per year. Quoted total includes VAT and any ICANN fee.',
  });
}

const registrar = defineProvider({
  id: 'atom', upstream: 'atom', name: 'Atom Registrar', credentials: ['ATOM_REGISTRAR_TOKEN'],
  batchSize: 50, quotes: true,
  async check(domains) {
    const headers = bearer(process.env.ATOM_REGISTRAR_TOKEN!);
    const bulk = domains.length > 1;
    const response = bulk
      ? await json(registrarBase + '/domains/check-bulk', {
          method: 'POST', headers, body: JSON.stringify({ domains }),
        })
      : await json(registrarBase + '/domains/check/' + encodeURIComponent(domains[0]), { headers });
    if (response.success !== true) throw new Error('Atom check failed');
    const data = response.data;
    // The bulk OpenAPI document leaves data open. Only accept the documented
    // single-name record shape. Missing labels never inherit another price.
    if (!bulk) return rows([data], availability);
    if (object(data) && Object.values(data).every(object)) {
      return rows(Object.entries(data).map(([name, value]) => {
        if (!object(value)) return null;
        if (value.domain !== undefined && (typeof value.domain !== 'string' ||
            normalizeDomain(value.domain) !== normalizeDomain(name))) return null;
        return { ...value, domain: name };
      }), availability);
    }
    return rows(list(data), availability);
  },
  async estimate(tld) {
    const response = await json(registrarBase + '/tld-pricing', {
      headers: bearer(process.env.ATOM_REGISTRAR_TOKEN!),
    });
    if (response.success !== true || !object(response.pricing) || response.currency !== 'USD') {
      throw new Error('Invalid Atom pricing catalog');
    }
    const price = response.pricing[tld];
    if (!object(price)) return null;
    return {
      currency: 'USD', registrationCost: money(price.register), renewalCost: money(price.renew),
      transferCost: money(price.transfer), mandatoryFees: money(price.icann_fee),
    };
  },
});

// Credentials are not interchangeable. A partnership search must not inherit
// a registrar key and anonymous semantic search must not get an OAuth token.
const partner = defineProvider({
  id: 'atom-market', upstream: 'atom', name: 'Atom Partnership',
  credentials: ['ATOM_PARTNER_TOKEN', 'ATOM_PARTNER_USER_ID'], batchSize: 1,
  notes: ['Partner authorization required. Atom requires credentials in the URL. Disable proxy URL logs.'],
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({
      api_token: process.env.ATOM_PARTNER_TOKEN!, user_id: process.env.ATOM_PARTNER_USER_ID!,
      query, page_size: String(limit),
    });
    if (tlds.length) params.set('tlds', tlds.join(','));
    const response = await json('https://www.atom.com/api/marketplace/partnership-search?' + params);
    if (response.success !== true) throw new Error('Atom partnership search failed');
    return rows(response.data, (row, domain) => ({
      domain, kind: 'buy-now', currency: 'USD', price: money(row.selling_price),
      listed: row.status === 'Approved' || row.status === 'Seller Approved',
    }), 'domain_name').filter(row => row.listed).map(({ listed, ...row }) => row);
  },
});

const auctions = defineProvider({
  id: 'atom-auctions', upstream: 'atom', name: 'Atom Auctions',
  credentials: ['ATOM_AUCTIONS_TOKEN', 'ATOM_AUCTIONS_USER_ID'], batchSize: 1,
  notes: ['Early access. Only public lot fields are retained.'],
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, status: 'live', per_page: String(limit) });
    if (tlds.length === 1) params.set('tld', tlds[0]);
    const response = await json('https://www.atom.com/api/auctions/v1/lots?' + params, {
      headers: { ...bearer(process.env.ATOM_AUCTIONS_TOKEN!), 'X-Atom-User-Id': process.env.ATOM_AUCTIONS_USER_ID! },
    });
    if (response.success !== true) throw new Error('Atom lot search failed');
    return rows(response.items, (row, domain) => row.status === 'live' ? [{
      domain, kind: 'auction', currency: 'USD', price: money(row.current_bid),
      nextBid: money(row.next_bid), endsAt: date(row.ends_at),
    }] : []).flat();
  },
});

const openSearch = defineProvider({
  id: 'atom-mcp', upstream: 'atom', name: 'Atom brandable search', credentials: [], batchSize: 1,
  async resale(query, _, limit) {
    return callMcp({ id: 'atom-mcp', url: mcp, tool: 'search_brandable_domains' },
      { concept: query, page_size: limit }, data => rows(list(data), (row, domain) => ({
        domain, kind: 'buy-now', price: money(row.selling_price ?? row.price),
        currency: typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : undefined,
      }), 'domain_name'));
  },
});

const generator = defineProvider({
  id: 'atom-generator', upstream: 'atom', name: 'Atom name generator',
  credentials: ['ATOM_MCP_TOKEN'], batchSize: 1, notes: ['OAuth domains:read only.'],
  async suggest(query, _, limit) {
    return callMcp({ id: 'atom-generator', url: mcp, tool: 'generate_domain_names', tokenEnv: 'ATOM_MCP_TOKEN' },
      { concept: query, count: limit }, data => rows(list(data).map(item => {
        if (typeof item === 'string') return { domain: item };
        return object(item) ? { domain: item.domain ?? item.domain_name } : null;
      }), (_, domain) => domain));
  },
});

export const atom = [registrar, partner, auctions, openSearch, generator];
