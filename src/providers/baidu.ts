import { createHmac } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, reportPartial } from '../http.js';
import type { Price } from '../types.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';

const host = 'bcd.baidubce.com';
// BCD API appendix lists different eligible suffixes for ASCII and Han labels.
const hanSuffixes = new Set('com cn cc 在线 中文网 co net tv wang 公司 我爱你 中国 网络 世界 top'.split(' '));
const asciiSuffixes = new Set([...hanSuffixes,
  ...'com.cn online live biz info org bid center chat city click club cm company email gl holiday host in love me mobi name net.cn nl org.cn pics press pw ren school site space store tech trade vip website wiki win ws xyz'.split(' '),
]);

function supported(name: string) {
  const { sld, tld } = splitDomain(name);
  const label = sld.startsWith('xn--') ? domainToUnicode(sld) : sld;
  const suffixes = /\p{Script=Han}/u.test(label) ? hanSuffixes : asciiSuffixes;
  return name.length <= 64 && /^[a-z0-9\p{Script=Han}-]+$/u.test(label) &&
    !label.includes('--') && suffixes.has(domainToUnicode(tld));
}

// BCE v1 for the two fixed GET resources only. The signing key is a hex
// string, and the canonical headers are sorted and URI-encoded by value.
function read(operation: 'search' | 'price', domain: string): Promise<unknown> {
  const path = '/v1/domain/' + operation;
  const query = 'domain=' + encodeURIComponent(domain);
  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const prefix = ['bce-auth-v1', process.env.BAIDU_ACCESS_KEY_ID!.trim(), date, 300].join('/');
  const key = createHmac('sha256', process.env.BAIDU_SECRET_ACCESS_KEY!.trim()).update(prefix).digest('hex');
  const canonical = ['GET', path, query, 'host:' + host, 'x-bce-date:' + encodeURIComponent(date)].join('\n');
  const signature = createHmac('sha256', key).update(canonical).digest('hex');
  return json('https://' + host + path + '?' + query, {
    headers: { host, 'x-bce-date': date, Authorization: prefix + '/host;x-bce-date/' + signature },
  });
}

const response = z.object({
  domainBasicInfoList: z.array(z.object({
    domainName: z.string(), status: z.enum(['UNREGISTERED', 'REGISTERED', 'RESERVED', 'UNKNOWN']),
  })).length(1),
});

async function priceFor(domain: string): Promise<Price> {
  const data = z.object({
    domain: z.string().optional(), domainName: z.string().optional(),
    originPrice: z.unknown(), price: z.unknown(), rechargePrice: z.unknown(), transferInPrice: z.unknown(),
  }).parse(await read('price', domain));
  // The field table uses domain, whereas the example uses domainName.
  const names = [data.domain, data.domainName].filter((s): s is string => s !== undefined);
  const registrationCost = money(data.price);
  if (!names.length || names.some(s => normalizeDomain(s) !== domain) || registrationCost === undefined) {
    throw new Error('Missing or mismatched BCD price');
  }
  const original = money(data.originPrice);
  return {
    currency: 'CNY', registrationCost, renewalCost: money(data.rechargePrice),
    transferCost: money(data.transferInPrice),
    promotion: original !== undefined && original > registrationCost ? 'First year reduced from CNY ' + original : undefined,
    note: 'First-year price. BCD does not return a minimum term in this response.',
  };
}

const baidu = defineProvider({
  id: 'baidu-bcd', name: 'Baidu AI Cloud Domains', upstream: 'baidu-bcd',
  credentials: ['BAIDU_ACCESS_KEY_ID', 'BAIDU_SECRET_ACCESS_KEY'], batchSize: 1, quotes: true,
  notes: ['BCD Open API access. Exact first-year prices are in CNY. No registry freshness guarantee.'],
  async check([domain]) {
    if (!supported(domain)) return [result(domain, 'unsupported', 'registrar', 'Outside BCD documented naming rules')];
    const [row] = response.parse(await read('search', domain)).domainBasicInfoList;
    if (normalizeDomain(row.domainName) !== domain) return [];
    switch (row.status) {
      case 'REGISTERED': return [result(domain, 'registered', 'registrar', 'BCD reports registered')];
      case 'RESERVED': return [result(domain, 'reserved', 'registrar', 'BCD reports a registry reservation')];
      case 'UNKNOWN': return [result(domain, 'unknown', 'registrar', 'BCD could not determine registration status')];
      case 'UNREGISTERED': {
        const price = await priceFor(domain).catch(() => {
          reportPartial('No matching Baidu price response');
          return undefined;
        });
        return [result(domain, 'unknown', 'registrar', 'BCD reports unregistered. Registry freshness unspecified.', price)];
      }
    }
  },
});

export const providers: SearchProvider[] = [baidu];
