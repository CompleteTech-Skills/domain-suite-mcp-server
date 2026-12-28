import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { json, ProviderError, readText, reportPartial, request, text } from '../../http.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import type { AvailabilityStatus, Price } from '../../types.js';

function invalid(): never {
  throw new ProviderError('Malformed or unsuccessful registrar response');
}

function transipGet(path: string) {
  return json('https://api.transip.nl/v6/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.TRANSIP_TOKEN, 'Content-Type': 'application/json' },
  });
}

export const transip = defineProvider({
  id: 'transip', name: 'TransIP', upstream: 'transip', credentials: ['TRANSIP_TOKEN'], batchSize: 20,
  rateLimits: [{ units: 'requests', limit: 1000, windowMs: 900_000 }],
  async check(domains) {
    // Same query encoding as TransIP's PHP client (http_build_query). Fetch forbids GET bodies.
    const query = new URLSearchParams(domains.map((name, i) => [`domainNames[${i}]`, name]));
    const { availability } = await transipGet('domain-availability?' + query);
    if (!Array.isArray(availability)) invalid();
    return availability.flatMap(row => {
      if (typeof row?.domainName !== 'string') return [];
      const status = row.status === 'free' && Array.isArray(row.actions) && row.actions.includes('register')
        ? 'available' : ['notfree', 'inyouraccount', 'internalpull', 'internalpush'].includes(row.status)
        ? 'registered' : row.status === 'unavailable' ? 'unavailable' : 'unknown';
      return [result(row.domainName, status, 'registrar', 'TransIP v6 registrar check. Registry freshness unspecified.')];
    });
  },
  async estimate(tld) {
    const { tld: row } = await transipGet('tlds/.' + tld);
    if (row?.name !== '.' + tld || !Array.isArray(row.capabilities)) invalid();
    if (!row.capabilities.includes('canRegister')) return null;
    const period = row.registrationPeriodLength;
    if (!Number.isSafeInteger(period) || period < 1 || !Number.isSafeInteger(row.price) || row.price < 0) invalid();
    const amount = row.price / 100;
    return {
      currency: 'UNKNOWN', unit: `per ${period} months`, reportedAmount: amount,
      minimumRegistrationYears: period % 12 === 0 ? period / 12 : undefined,
      totalInitialCost: amount, registrationCost: period === 12 ? amount : undefined,
      renewalCost: period === 12 && Number.isSafeInteger(row.recurringPrice) && row.recurringPrice >= 0
        ? row.recurringPrice / 100 : undefined,
      note: 'TLD tariff converted from cents. Currency omitted by the v6 TLD schema.',
    };
  },
});

async function don(action: 'domain/check' | 'tool/domainsuggests', params: Record<string, string>) {
  const data = await json(`https://simple-api.dondominio.net/${action}/`, {
    method: 'POST', body: new URLSearchParams({
      apiuser: process.env.DONDOMINIO_USER!, apipasswd: process.env.DONDOMINIO_PASSWORD!, ...params,
    }),
  });
  if (data?.success !== true || data.errorCode !== 0 || data.action !== action) invalid();
  return data.responseData;
}

export const dondominio = defineProvider({
  id: 'dondominio', name: 'DonDominio / MrDomain', upstream: 'dondominio',
  credentials: ['DONDOMINIO_USER', 'DONDOMINIO_PASSWORD'], batchSize: 1, quotes: true,
  bulk: false, explicitOnly: true, maxRequests: 1,
  notes: ['Own approved account and IP only. No third-party use or mass searches. Single-name checks only.'],
  async check([domain]) {
    const { domains } = await don('domain/check', { domain });
    if (!Array.isArray(domains) || domains.length !== 1) invalid();
    const row = domains[0];
    if (typeof row?.punycode !== 'string' || typeof row.available !== 'boolean') invalid();
    const quote = row.available && money(row.price) !== undefined && /^[A-Z]{3}$/.test(row.currency) ? {
      registrationCost: money(row.price), currency: row.currency, unit: 'year',
      premium: typeof row.premium === 'boolean' ? row.premium : undefined,
    } : undefined;
    return [result(row.punycode, row.available ? row.premium === true ? 'premium' : 'available' : 'unavailable',
      'registrar', 'DonDominio domain/check. Registry freshness unspecified.', quote)];
  },
  async suggest(query, tlds, limit) {
    const supported = tlds.filter(tld => ['com', 'net', 'tv', 'cc'].includes(tld));
    if (!supported.length) return [];
    const data = await don('tool/domainsuggests', { query, tlds: supported.join(',') });
    if (!data?.suggests || typeof data.suggests !== 'object' || Array.isArray(data.suggests)) invalid();
    const names: string[] = [];
    for (const [word, choices] of Object.entries(data.suggests)) {
      if (!choices || typeof choices !== 'object') continue;
      for (const [suffix, selected] of Object.entries(choices)) {
        if (selected === true && supported.includes(suffix)) names.push(`${word}.${suffix}`);
        if (names.length >= limit) return names;
      }
    }
    return names;
  },
});

const xml = new XMLParser({ processEntities: false, parseTagValue: false });
export const loopia = defineProvider({
  id: 'loopia', name: 'Loopia', upstream: 'loopia', credentials: ['LOOPIA_USER', 'LOOPIA_PASSWORD'],
  batchSize: 1, rateLimits: [{ units: 'requests', limit: 15, windowMs: 60_000 }],
  async check([domain]) {
    const params = [process.env.LOOPIA_USER, process.env.LOOPIA_PASSWORD, domain];
    const body = new XMLBuilder().build({ methodCall: {
      methodName: 'domainIsFree', params: { param: params.map(value => ({ value: { string: value } })) },
    } });
    const raw = await text('https://api.loopia.se/RPCSERV', {
      method: 'POST', body, headers: { 'Content-Type': 'text/xml; charset=utf-8' },
    });
    if (raw.includes('<!') || XMLValidator.validate(raw) !== true) invalid();
    const parsed = xml.parse(raw)?.methodResponse;
    const value = parsed?.params?.param?.value;
    if (parsed?.fault || !value) invalid();
    const status = typeof value === 'string' ? value : value.string;
    if (status !== 'OK' && status !== 'DOMAIN_OCCUPIED') invalid();
    return [result(domain, status === 'OK' ? 'available' : 'unavailable', 'registrar',
      'Loopia XML-RPC domainIsFree. Registry freshness unspecified.')];
  },
});

async function inwxRpc(method: 'account.login' | 'domain.check' | 'account.logout' | 'domain.getalldomainprices' | 'domain.getPrices',
  params: Record<string, unknown>, cookie?: string) {
  const response = await request('https://api.domrobot.com/jsonrpc/', {
    method: 'POST', body: JSON.stringify({ method, params }),
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
  }, [], { retry: method === 'domain.check' });
  const data = JSON.parse(await readText(response));
  if (data?.code !== 1000) invalid();
  return { data: data.resData, cookie: response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') };
}

async function inwxExact(name: string, cookie: string): Promise<Price | undefined> {
  const { data } = await inwxRpc('domain.getalldomainprices', { domain: [name] }, cookie);
  // This method takes a list but the schema does not require echoing the name
  // inside each result. Only accept a single result for a single request.
  const row = Array.isArray(data?.domain) && data.domain.length === 1
    ? data.domain[0] : data?.domain?.[name];
  if (!row || (row.domain && normalizeDomain(row.domain) !== name) ||
      typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)) return;
  const promo = row.promo === true && row.promoType === 'reg';
  const amount = money(promo ? row.promoPriceWithVat : row.regPriceWithVat);
  if (amount === undefined) return;
  const years = typeof row.period === 'string' && /^[1-9]\d?Y$/i.test(row.period)
    ? parseInt(row.period, 10) : undefined;
  return {
    currency: row.currency, reportedAmount: amount, registrationCost: years === 1 ? amount : undefined,
    totalInitialCost: years ? amount : undefined, minimumRegistrationYears: years,
    renewalTermCost: money(row.renewalPriceWithVat), transferCost: money(row.transferPriceWithVat),
    premium: typeof row.premium === 'boolean' ? row.premium : undefined,
    promotion: promo ? 'Registration promotion' : undefined, note: 'INWX domain fee including VAT.',
  };
}

export const inwx = defineProvider({
  id: 'inwx', name: 'INWX', upstream: 'inwx', credentials: ['INWX_USER', 'INWX_PASSWORD'],
  batchSize: 10, estimates: true, quotes: true, concurrency: 1,
  notes: ['Requires a dedicated API user authorized to check names without an interactive second factor.'],
  async check(domains) {
    const auth = await inwxRpc('account.login', { user: process.env.INWX_USER, pass: process.env.INWX_PASSWORD });
    if (!auth.cookie) invalid();
    try {
      if (auth.data?.tfa && auth.data.tfa !== '0') throw new ProviderError('INWX requires an additional login factor');
      const { data } = await inwxRpc('domain.check', { domain: domains, wide: 1 }, auth.cookie);
      if (!Array.isArray(data?.domain)) invalid();
      const checks: CheckResult[] = data.domain.flatMap((row: Record<string, unknown>) => {
        if (typeof row?.domain !== 'string') return [];
        const status = row.avail === 1 || row.avail === true ? 'available'
          : row.avail === 0 || row.avail === false ? 'unavailable' : 'unknown';
        return [result(row.domain, status, typeof row.checkmethod === 'string' && /^epp$/i.test(row.checkmethod)
          ? 'registry' : 'registrar', 'INWX DomRobot domain.check.')];
      });
      try {
        if (domains.length === 1 && checks.length === 1 && checks[0].status === 'available' &&
            normalizeDomain(checks[0].domain) === domains[0]) {
          checks[0].quote = await inwxExact(domains[0], auth.cookie);
          if (checks[0].quote?.premium) checks[0].status = 'premium';
          if (checks[0].quote) return checks;
          reportPartial('Missing INWX name-specific price');
        }
        const tld = [...new Set(domains.map(domain => splitDomain(domain).tld))];
        const prices = await inwxRpc('domain.getPrices', { tld, vat: true }, auth.cookie);
        if (!Array.isArray(prices.data?.price)) invalid();
        for (const check of checks) {
          const suffix = splitDomain(check.domain).tld;
          const row = prices.data.price.find((item: { tld?: string }) => item?.tld === suffix);
          if (!row || typeof row.currency !== 'string' || money(row.createPrice) === undefined) continue;
          check.quote = {
            currency: row.currency, registrationCost: money(row.createPrice), exact: false,
            minimumRegistrationYears: row.createPeriod, renewalCost: money(row.renewalPrice),
            transferCost: money(row.transferPrice), note: 'Annual TLD tariff including VAT.',
          };
        }
      } catch { reportPartial('INWX pricing unavailable'); }
      return checks;
    } finally {
      await inwxRpc('account.logout', {}, auth.cookie).catch(() => reportPartial('INWX session close failed'));
    }
  },
});

function netimGet(path: string) {
  return json('https://rest.netim.com/3.0/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.NETIM_SESSION_TOKEN, 'Content-Type': 'application/json' },
  });
}

function netimPrice(row: Record<string, unknown>): Price | undefined {
  const price = money(row?.Fee4Registration);
  if (price === undefined) return;
  const end = row.RegistrationDiscountEndDate;
  const promo = typeof end === 'string' && /^\d{4}-\d{2}-\d{2}/.test(end)
    ? 'Registration discount until ' + end.slice(0, 10) : 'Registration discount';
  return {
    reportedAmount: price, currency: typeof row.FeeCurrency === 'string' && /^[A-Z]{3}$/.test(row.FeeCurrency)
      ? row.FeeCurrency : 'UNKNOWN',
    renewalCost: money(row.Fee4Renewal), transferCost: money(row.Fee4Transfer),
    premium: typeof row.IsPremium === 'boolean' ? row.IsPremium : undefined,
    promotion: row.RegistrationDiscount === true ? promo : undefined,
    note: 'Netim registration fee. Registration period omitted from the fee response.',
  };
}

function netimStatus(code: unknown, reason: unknown): AvailabilityStatus {
  if (code === 'CLOSED') return 'restricted';
  if (code === 'NOT SOLD') return 'unsupported';
  if (code === 'UNKNOWN') return 'unknown';
  if (code !== 'AVAILABLE' && code !== 'NOT AVAILABLE') return 'failed';
  if (reason === 'RESERVED') return 'reserved';
  if (reason === 'PENDING APPLICATION') return 'restricted';
  if (reason && reason !== 'PREMIUM') return 'unknown';
  if (code === 'NOT AVAILABLE') return 'registered';
  return reason === 'PREMIUM' ? 'premium' : 'available';
}

export const netim = defineProvider({
  id: 'netim', name: 'Netim', upstream: 'netim', credentials: ['NETIM_SESSION_TOKEN'],
  batchSize: 10, quotes: true, rateLimits: [{ units: 'domains', limit: 5000, windowMs: 86_400_000 }],
  notes: ['Supply an existing REST 3.0 bearer session. Price enrichment only on single-name checks.'],
  async check(domains) {
    const rows = await netimGet(`domain/${domains.join(';')}/check/`);
    if (!Array.isArray(rows)) invalid();
    const checks = rows.flatMap(row => {
      if (typeof row?.domain !== 'string') return [];
      return [result(row.domain, netimStatus(row.result, row.reason), 'registry', 'Netim DAS via REST 3.0.')];
    });
    if (domains.length === 1 && checks.length === 1 && ['available', 'premium'].includes(checks[0].status)
        && normalizeDomain(checks[0].domain) === domains[0]) {
      try {
        checks[0].quote = netimPrice(await netimGet(`domain/${domains[0]}/price/`));
        if (!checks[0].quote) reportPartial('Missing Netim registration fee');
      } catch {
        reportPartial('Netim registration fee lookup failed');
      }
    }
    return checks;
  },
  async estimate(tld) {
    const rows = await netimGet('tlds/price-list/');
    if (!Array.isArray(rows)) invalid();
    return netimPrice(rows.find(row => row?.tld === tld)) ?? null;
  },
});
