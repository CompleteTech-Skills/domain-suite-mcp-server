import { createHash, createHmac, randomBytes } from 'node:crypto';
import { TtlCache } from '../cache.js';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { ProviderError, readText, reportPartial, request } from '../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';

// WEST4 OpenAPI v1.4.2 and the vendor's portable WHMCS module. The module
// documents three more sites for lookups only. Access keys are site-specific.
const sites = [
  ['cnobin', 'CNOBIN', 'cnobin.com', 'CNOBIN', true],
  ['bizcn', 'BizCN', 'bizcn.com', 'BIZCN', true],
  ['dns-com-cn', 'DNS.com.cn', 'dns.com.cn', 'DNS_COM_CN', true],
  ['west-xyz', 'West.xyz', 'west.xyz', 'WEST_XYZ', true],
  ['west-cn-v4', 'West.cn v4', 'west.cn', 'WEST_CN_V4', false],
  ['35-com', '35.com', '35.com', 'THIRTYFIVE_COM', false],
  ['365-hk', '365.hk', '365.hk', 'THREESIXTYFIVE_HK', false],
] as const;

type Path = '/public/domain/query' | '/public/domain/price' | '/manager/domain/tools/priceinfo';

function parseRows(data: any): CheckResult[] {
  const answer: CheckResult[] = [];
  const note = 'WEST4 current registrar indication. Registry confirmation unspecified.';
  if (Array.isArray(data?.success) && Array.isArray(data.fail) && Array.isArray(data.error)) {
    for (const group of ['success', 'fail', 'error']) {
      for (const row of data[group]) {
        if (typeof row?.domain !== 'string') continue;
        if (group === 'error') answer.push(result(row.domain, 'failed', 'registrar', 'WEST4 channel error'));
        else if (group === 'fail') {
          answer.push(result(row.domain, row.msg === 'Domain exists' ? 'registered' : 'unavailable',
            'registrar', 'WEST4 declined registration'));
        } else answer.push(result(row.domain, row.ispremium === true ? 'premium' : 'available', 'registrar', note));
      }
    }
    return answer;
  }
  // WHMCS 1.0 also describes a flat list format. An absent or ambiguous
  // flag must never become a negative result merely through coercion.
  const list = data?.results ?? data?.list ?? data;
  if (!Array.isArray(list)) throw new ProviderError('Invalid WEST4 response');
  for (const item of list) {
    const domain = item?.domain ?? item?.name;
    if (typeof domain !== 'string') continue;
    const fields = [item.allow, item.avail, item.status].filter(v => v !== undefined);
    const status = fields.length && fields.every(v => [true, 1, '1', 'available', 'unregistered'].includes(v))
      ? item.ispremium === true ? 'premium' : 'available'
      : fields.length && fields.every(v => [false, 0, '0', 'registered'].includes(v)) ? 'unavailable' : 'failed';
    answer.push(result(domain, status, 'registrar', note));
  }
  return answer;
}

export const providers: SearchProvider[] = sites.map(([id, name, host, prefix, priced]) => {
  const key = prefix + '_ACCESS_KEY_ID';
  const secret = prefix + '_ACCESS_KEY_SECRET';
  const tier = prefix + '_PRICE_TIER';
  const rates = new TtlCache<any[]>(15_000, 1);
  async function post(path: Path, fields: Record<string, string>) {
    const credential = process.env[key]!;
    const date = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const body = new URLSearchParams(fields).toString();
    const hash = createHash('sha256').update(body).digest('hex');
    const canonical = ['WEST4-HMAC-SHA256', credential, date, nonce, 'POST', path, '', hash].join('\n');
    const signature = createHmac('sha256', process.env[secret]!).update(canonical).digest('hex');
    const response = await request('https://v4.' + host + path, {
      method: 'POST', body, headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', Accept: 'application/json',
        Authorization: 'WEST4-HMAC-SHA256 Credential=' + credential + ', Signature=' + signature,
        'X-West-Date': date, 'X-West-Nonce': nonce, 'X-West-Content-SHA256': hash,
      },
    }, [], { retry: false }); // a retry requires a new signature and nonce
    let envelope;
    try { envelope = JSON.parse(await readText(response)); }
    catch { throw new ProviderError('Invalid WEST4 response'); }
    if (envelope?.code !== 200) throw new ProviderError('WEST4 application error');
    return envelope.data;
  }

  return defineProvider({
    id, name, upstream: 'West.cn', batchSize: 5, credentials: [key, secret],
    optional: priced ? [tier] : [], metered: true, minIntervalMs: 250, concurrency: 1,
    requestsPerDomain: priced ? 2 : 1, estimates: priced,
    notes: ['Use a site-specific read key with authorized source IP. No drop catching.',
      ...priced ? ['For a single name the price simulation is indicative. Optionally set ' + tier +
        ' to the numeric account tier for standard ASCII catalog rates.'] : []],
    async check(domains) {
      // Keep the native product strictly inside the requested set. A list of
      // distinct labels with distinct suffixes would send unrequested names.
      const labels = new Set(domains.map(d => splitDomain(d).sld));
      const groups = new Map<string, string[]>();
      for (const domain of domains) {
        const { sld, tld } = splitDomain(domain);
        const group = priced && labels.size > 1 ? '.' + tld : sld;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group)!.push(group.startsWith('.') ? sld : '.' + tld);
      }
      const rows: CheckResult[] = [];
      for (const [group, members] of groups) {
        const fields = group.startsWith('.') ? { domains: members.join(','), suffixs: group }
          : { domains: group, suffixs: members.join(',') };
        try {
          const names = new Set(members.map(value => group.startsWith('.') ? value + group : group + value));
          for (const row of parseRows(await post('/public/domain/query', fields))) {
            try {
              if (names.has(normalizeDomain(row.domain))) rows.push(row);
            } catch { /* malformed echoes count as omissions */ }
          }
        } catch (error) {
          if (!rows.length) throw error;
          reportPartial('WEST4 batch incomplete');
          break;
        }
      }
      // Keep name-specific price simulation out of multi-name checks. Request
      // it only for an explicitly configured account tier and a single result.
      if (priced && domains.length === 1 && rows.length === 1 &&
          /^\d+$/.test(process.env[tier] ?? '') && ['available', 'premium'].includes(rows[0].status)) {
        try {
          if (normalizeDomain(rows[0].domain) !== domains[0]) return rows;
          const data = await post('/manager/domain/tools/priceinfo', { domain: domains[0], years: '1' });
          const cost = money(data?.newPrice);
          if (normalizeDomain(data?.strdomain) !== domains[0] || data?.years !== 1 || cost === undefined) {
            throw new Error('Invalid price');
          }
          rows[0].quote = { currency: 'CNY', registrationCost: cost, minimumRegistrationYears: 1,
            exact: false, premium: rows[0].status === 'premium' ? true : undefined, note: 'One-year simulation only' };
        } catch { reportPartial('WEST4 simulation unavailable'); }
      }
      return rows;
    },
    estimate: !priced ? undefined : async tld => {
      const level = process.env[tier] ?? '';
      if (!/^\d+$/.test(level)) return null;
      const catalog = await rates.getOrLoad(id, async () => {
        const data = await post('/public/domain/price', {});
        if (!Array.isArray(data?.enData)) throw new ProviderError('Invalid WEST4 price catalog');
        return data.enData;
      });
      const records = catalog.filter(r => r?.suffix === '.' + tld);
      if (records.length !== 1) return null;
      const registrationCost = money(records[0].buy?.[level]?.['1']);
      if (registrationCost === undefined) return null;
      return { currency: 'CNY', registrationCost, renewalCost: money(records[0].renew?.[level]?.['1']),
        note: 'Standard ASCII tier rates. Excludes premium names and display-only conversion.' };
    },
  });
});
