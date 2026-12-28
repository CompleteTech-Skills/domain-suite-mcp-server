import { randomUUID } from 'node:crypto';
import OpenApi from '@alicloud/openapi-util';
import { Request as TeaRequest } from '@alicloud/tea-typescript';
import TencentSign from 'tencentcloud-sdk-nodejs-common/tencentcloud/common/sign.js';
import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

// Use the vendors' signers but the same bounded, no-redirect transport as other providers.
async function alibabaRpc(action: 'CheckDomain' | 'CheckIntlFixPriceDomainStatus', query: Record<string, string>) {
  const env = process.env;
  const region = env.ALIBABA_CLOUD_REGION_ID || 'cn-hangzhou';
  if (!['cn-hangzhou', 'ap-southeast-1'].includes(region)) throw new Error('Unsupported Alibaba Cloud region');
  const host = region === 'cn-hangzhou' ? 'domain.aliyuncs.com' : 'domain-intl.aliyuncs.com';
  const signer = OpenApi.default;
  const algorithm = 'ACS3-HMAC-SHA256';
  const digest = signer.hexEncode(signer.hash(Buffer.alloc(0), algorithm));
  const headers: Record<string, string> = {
    host, accept: 'application/json', 'x-acs-action': action, 'x-acs-version': '2018-01-29',
    'x-acs-date': signer.getTimestamp(), 'x-acs-signature-nonce': randomUUID(), 'x-acs-content-sha256': digest,
  };
  if (env.ALIBABA_CLOUD_SECURITY_TOKEN) {
    headers['x-acs-accesskey-id'] = env.ALIBABA_CLOUD_ACCESS_KEY_ID!;
    headers['x-acs-security-token'] = env.ALIBABA_CLOUD_SECURITY_TOKEN;
  }
  const req = Object.assign(new TeaRequest(), { method: 'POST', pathname: '/', headers, query });
  headers.authorization = signer.getAuthorization(req, algorithm, digest,
    env.ALIBABA_CLOUD_ACCESS_KEY_ID!, env.ALIBABA_CLOUD_ACCESS_KEY_SECRET!);
  const data = await json(`https://${host}/?${new URLSearchParams(query)}`, { method: req.method, headers });
  if (data?.Code || data?.Success === false) throw new Error('Alibaba Cloud RPC failed');
  return data;
}

export const alibaba = defineProvider({
  id: 'alibaba-cloud', name: 'Alibaba Cloud Domains', upstream: 'alibaba-cloud',
  credentials: ['ALIBABA_CLOUD_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET'],
  optional: ['ALIBABA_CLOUD_SECURITY_TOKEN', 'ALIBABA_CLOUD_REGION_ID'],
  batchSize: 1, minIntervalMs: 100, quotes: true, estimates: true,
  notes: ['Use cn-hangzhou or ap-southeast-1. Fixed-price listings require an exact domain query.'],
  async check([domain]) {
    const data = await alibabaRpc('CheckDomain', {
      DomainName: domain, FeeCommand: 'create', FeePeriod: '1', FeeCurrency: 'USD', Lang: 'en',
    });
    const { DomainName: name, Avail, Premium } = z.object({
      DomainName: z.string(), Avail: z.string(), Premium: z.enum(['true', 'false']).optional(),
    }).parse(data);
    if (Avail === '1') {
      const premium = Premium === 'true';
      // StaticPriceInfo is explicitly in yuan, even when dynamic fees were requested in USD.
      const rates = data.StaticPriceInfo?.PriceInfo;
      const annual = Array.isArray(rates) && rates.find(row => row?.action === 'activate' && row.period === 12);
      const amount = money(premium ? data.Price : annual?.money);
      return [result(name, premium ? 'premium' : 'available', 'registry', 'Alibaba Cloud CheckDomain accepted registration',
        amount === undefined ? undefined : {
          currency: premium ? 'USD' : 'CNY', registrationCost: amount, minimumRegistrationYears: 1,
          premium: Premium === undefined ? undefined : premium, exact: premium,
          note: premium ? 'One-year premium registration fee' : 'Static activation rate for 12 months',
        })];
    }
    if (Avail === '0') return [result(name, 'unavailable', 'registry', 'Registration unavailable')];
    if (Avail === '-2' || Avail === '-3') return [result(name, 'restricted', 'registry', 'Suspended or blocked')];
    if (Avail === '3' || Avail === '4') return [result(name, 'unknown', 'registrar', 'Pre-registration or backorder only')];
    return [result(name, 'failed', 'registrar', 'CheckDomain did not return a usable status')];
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const { Module: item } = await alibabaRpc('CheckIntlFixPriceDomainStatus', { Domain: domain });
    if (!item || normalizeDomain(item.Domain) !== domain) return [];
    const expiry = Number.isSafeInteger(item.EndTime) ? new Date(item.EndTime * 1000) : undefined;
    if (expiry && expiry.getTime() <= Date.now()) return [];
    return [{
      domain, kind: 'fixed-price', price: money(item.Price),
      currency: item.Currency === 'RMB' ? 'CNY' : item.Currency === 'USD' ? 'USD' : undefined,
      endsAt: expiry?.toISOString(),
    }];
  },
});

type TencentAction = 'CheckDomain' | 'CheckIntlDomainNew' | 'DescribeDomainPriceList' | 'DescribePreReleaseList' | 'DescribePreAuctionList';

async function tencentRpc(action: TencentAction, payload: Record<string, unknown>) {
  const intl = action === 'CheckIntlDomainNew';
  const prefix = intl ? 'TENCENTCLOUD_INTL_' : 'TENCENTCLOUD_';
  const url = intl ? 'https://domain.intl.tencentcloudapi.com/' : 'https://domain.tencentcloudapi.com/';
  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8', 'X-TC-Action': action, 'X-TC-Version': '2018-08-08',
    'X-TC-Timestamp': String(timestamp),
  };
  const token = process.env[prefix + 'TOKEN'];
  if (token) headers['X-TC-Token'] = token;
  headers.Authorization = TencentSign.default.sign3({
    service: 'domain', url, timestamp, headers, payload, multipart: false, boundary: '',
    secretId: process.env[prefix + 'SECRET_ID']!, secretKey: process.env[prefix + 'SECRET_KEY']!,
  });
  const data = await json(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  if (!data?.Response || data.Response.Error) throw new Error('Tencent Cloud RPC failed');
  return data.Response;
}

export const tencentIntl = defineProvider({
  id: 'tencent-intl', name: 'Tencent Cloud Domains (International)', upstream: 'tencent-cloud',
  credentials: ['TENCENTCLOUD_INTL_SECRET_ID', 'TENCENTCLOUD_INTL_SECRET_KEY'], optional: ['TENCENTCLOUD_INTL_TOKEN'],
  batchSize: 1, minIntervalMs: 100, quotes: true,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 1000 }],
  notes: ['International credentials only. CheckIntlDomainNew does not specify a currency.'],
  async check([domain]) {
    const data = await tencentRpc('CheckIntlDomainNew', { Domain: domain, Period: '1' });
    const { DomainName: name, Available, BlackWord, Premium } = z.object({
      DomainName: z.string(), Available: z.boolean(), BlackWord: z.boolean(), Premium: z.boolean(),
    }).parse(data);
    if (BlackWord) return [result(name, 'restricted', 'registrar', 'Restricted word')];
    if (!Available) return [result(name, 'unavailable', 'registrar', 'Registration unavailable')];
    const price = money(data.RealPrice);
    return [result(name, Premium ? 'premium' : 'available', 'registrar',
      'International registrar indication. Registry freshness unknown.', price === undefined ? undefined : {
        currency: 'UNKNOWN', reportedAmount: price, premium: Premium,
        registrationCost: !Premium || data.Period === 1 ? price : undefined,
        renewalCost: Premium ? money(data.FeeRenew) : undefined,
        transferCost: Premium ? money(data.FeeTransfer) : undefined,
      })];
  },
});

export const tencent = defineProvider({
  id: 'tencent-cloud', name: 'Tencent Cloud Domains (China)', upstream: 'tencent-cloud',
  credentials: ['TENCENTCLOUD_SECRET_ID', 'TENCENTCLOUD_SECRET_KEY'], optional: ['TENCENTCLOUD_TOKEN'],
  batchSize: 1, minIntervalMs: 100, quotes: true,
  notes: ['Mainland China price schedule. Resale covers the first page of pre-release names and current auctions.'],
  async check([domain]) {
    const data = await tencentRpc('CheckDomain', { DomainName: domain, Period: '1' });
    const { DomainName: name, Available, BlackWord, Premium } = z.object({
      DomainName: z.string(), Available: z.boolean(), BlackWord: z.boolean().optional(), Premium: z.boolean().optional(),
    }).parse(data);
    if (BlackWord) return [result(name, 'restricted', 'registry', 'Restricted word')];
    if (!Available) return [result(name, 'unavailable', 'registry', 'Registration unavailable')];
    const price = data.Period === 1 || Premium === false ? money(data.RealPrice) : undefined;
    return [result(name, Premium ? 'premium' : 'available', 'registry', 'Tencent Cloud CheckDomain accepted registration',
      price === undefined ? undefined : {
        currency: 'CNY', minimumRegistrationYears: 1, premium: Premium, registrationCost: price,
        renewalCost: Premium ? money(data.FeeRenew) : undefined, transferCost: Premium ? money(data.FeeTransfer) : undefined,
      })];
  },
  async estimate(tld) {
    const response = await tencentRpc('DescribeDomainPriceList', {
      TldList: [`.${tld}`], Year: [1], Operation: ['new', 'renew', 'tran'],
    });
    const rows = z.array(z.object({
      Tld: z.string(), Year: z.number(), Operation: z.string(), RealPrice: z.unknown(),
    })).parse(response.PriceList);
    const rate = (operation: string) => money(rows.find(row =>
      row.Year === 1 && row.Operation === operation && row.Tld.toLowerCase() === `.${tld}`)?.RealPrice);
    if (rate('new') === undefined) return null;
    return {
      currency: 'CNY', registrationCost: rate('new'), renewalCost: rate('renew'), transferCost: rate('tran'),
      minimumRegistrationYears: 1,
    };
  },
  async resale(query, _tlds, limit) {
    const rows = z.array(z.object({ Domain: z.string(), Price: z.unknown() }));
    const releases = await tencentRpc('DescribePreReleaseList', { Keywords: query, PageNumber: 1, PageSize: limit });
    const items: Listing[] = rows.parse(releases.PreReleaseList).map(row =>
      ({ domain: row.Domain, kind: 'pre-release', currency: 'CNY', price: money(row.Price) }));
    if (items.length < limit) {
      try {
        const auctions = await tencentRpc('DescribePreAuctionList', { PageNumber: 1, PageSize: 100 });
        for (const row of rows.parse(auctions.PreAuctionList)) {
          if (row.Domain.toLowerCase().includes(query.toLowerCase())) {
            items.push({ domain: row.Domain, kind: 'auction', currency: 'CNY', price: money(row.Price) });
          }
        }
      } catch (error) {
        if (!items.length) throw error;
        reportPartial('Tencent auction list could not be retrieved');
      }
    }
    return items.slice(0, limit);
  },
});

export const huawei = defineProvider({
  id: 'huawei-cloud', name: 'Huawei Cloud Domains', upstream: 'Xinnet / West.cn',
  credentials: ['HUAWEICLOUD_DOMAINS_TOKEN'], batchSize: 1,
  async check([domain]) {
    const data = await json('https://domain.myhuaweicloud.com/v2/domains/actions/check-domain-availability', {
      method: 'POST',
      headers: { 'X-Auth-Token': process.env.HUAWEICLOUD_DOMAINS_TOKEN!, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain_name: domain }),
    });
    switch (data?.availability) {
      case '1': return [result(domain, 'available', 'registry', 'Huawei Cloud registration check succeeded')];
      case '0': return [result(domain, 'unavailable', 'registry', 'Registration unavailable')];
      case '-2': return [result(domain, 'unknown', 'registrar', 'High-value word without affirmative availability')];
      case '-3': return [result(domain, 'restricted', 'registry', 'Restricted word')];
      default: return [result(domain, 'failed', 'registrar', 'Missing or invalid Huawei Cloud availability')];
    }
  },
});
