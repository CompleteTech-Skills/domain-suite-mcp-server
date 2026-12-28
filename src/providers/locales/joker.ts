import { ProviderError, readText, reportPartial, request } from '../../http.js';
import { queryTcp } from '../eu-registry/tcp.js';
import { defineProvider, money, result } from '../base.js';
import type { Price } from '../../types.js';

// DMAPI returns a line protocol with a status header, then command-specific fields.
async function dmapi(action: 'login' | 'logout' | 'domain-check', params: Record<string, string>) {
  const url = new URL('https://dmapi.joker.com/request/' + action);
  url.search = new URLSearchParams(params).toString();
  const response = await request(url, {}, [], { retry: action === 'domain-check' });
  const data = await readText(response);
  const fields = new Map<string, string>();
  for (const line of data.split(/\r?\n/)) {
    const parts = /^([a-z-]+):\s*(.+?)\s*$/i.exec(line.trim());
    if (!parts) continue;
    const key = parts[1].toLowerCase();
    if (fields.has(key) && ['status-code', 'auth-sid', 'domain-status', 'domain-price-create'].includes(key)) {
      throw new ProviderError('Ambiguous DMAPI response');
    }
    fields.set(key, parts[2]);
  }
  if (!/^(?:0|1\d{3})$/.test(fields.get('status-code') ?? '')) {
    throw new ProviderError('DMAPI command failed');
  }
  return fields;
}

function dmapiQuote(data: Map<string, string>, premium: boolean): Price | undefined {
  const match = /^(\d+(?:\.\d+)?) ([A-Z]{3}) ([1-9]\d?)y$/.exec(data.get('domain-price-create') ?? '');
  if (!match) return;
  const years = Number(match[3]);
  const amount = money(match[1]);
  const promo = data.get('domain-price-promo');
  return {
    currency: match[2], premium, minimumRegistrationYears: years, totalInitialCost: amount,
    registrationCost: years === 1 ? amount : undefined, feesIncluded: true,
    promotion: promo && /^\d{4}-\d\d-\d\dT[\d:.]+Z \d{4}-\d\d-\d\dT[\d:.]+Z$/.test(promo) ? promo : undefined,
    note: 'Joker DMAPI final quoted charge for the returned period.',
  };
}

export const joker = defineProvider({
  id: 'joker', name: 'Joker.com DMAPI', upstream: 'joker', credentials: ['JOKER_API_KEY'],
  batchSize: 1, quotes: true,
  notes: ['Use a read-only reseller key. DMAPI sends the key and session ID in HTTPS query strings.'],
  async check([domain]) {
    const login = await dmapi('login', { 'api-key': process.env.JOKER_API_KEY! });
    const session = login.get('auth-sid');
    if (!session) throw new ProviderError('Missing DMAPI session');
    try {
      const fields = await dmapi('domain-check', {
        'auth-sid': session, domain, 'check-price': 'create', period: '1',
      });
      const status = fields.get('domain-status');
      if (status !== 'available' && status !== 'premium' && status !== 'unavailable') {
        throw new ProviderError('Unknown DMAPI registration status');
      }
      // Joker explicitly warns against parsing free-text domain-status-reason.
      return [result(domain, status, 'registrar', 'Joker domain-check. Registry freshness unspecified.',
        status === 'unavailable' ? undefined : dmapiQuote(fields, status === 'premium'))];
    } finally {
      await dmapi('logout', { 'auth-sid': session }).catch(() => reportPartial('DMAPI session close failed'));
    }
  },
});

// The IP-allowlisted daemon is a separate opt-in. No credentials travel over plaintext TCP.
export const jokerDas = defineProvider({
  id: 'joker-das', name: 'Joker.com check-domain daemon', upstream: 'joker', credentials: [],
  batchSize: 1, optional: ['JOKER_IDN_LANGUAGE'],
  notes: ['Requires reseller source IP approval. Plaintext TCP. Set the registry language tag for IDNs.'],
  async check([domain]) {
    const language = process.env.JOKER_IDN_LANGUAGE;
    const idn = /(?:^|\.)xn--/.test(domain);
    if (idn && (!language || !/^[a-z]{2,3}$/i.test(language))) {
      return [result(domain, 'unsupported', 'registrar', 'An IDN language tag is required')];
    }
    const query = 'domain:' + domain + (idn ? ' lang=' + language : '');
    const raw = await queryTcp({ host: 'whois.joker.com', port: 4343, query });
    const row = /^domain:(\S+) (free|registered|unknown)(?: [^\r\n]*)?$/.exec(raw.trim());
    if (!row) throw new ProviderError('Invalid Joker daemon response');
    // "registered" may also indicate a restriction on IDN languages.
    const status = row[2] === 'registered' ? 'unavailable' : row[2] === 'free' ? 'available' : 'unknown';
    return [result(row[1], status, 'registrar', 'Joker check-domain daemon. IDN policy can affect this response.')];
  },
});
