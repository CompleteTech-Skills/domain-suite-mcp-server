import { isIPv4 } from 'node:net';
import { XMLParser } from 'fast-xml-parser';
import { text } from '../http.js';
import { defineProvider, money, result, type CheckResult } from './base.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  processEntities: false,
  maxNestedTags: 16,
});

function list<T>(value?: T | T[]): T[] {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

async function command(name: string, parameters: Record<string, string>) {
  const clientIp = process.env.NAMECHEAP_CLIENT_IP!.trim();
  if (!isIPv4(clientIp)) throw new Error('Namecheap requires an allowlisted IPv4 address.');
  const user = process.env.NAMECHEAP_API_USER!.trim();
  const params = new URLSearchParams({
    ApiUser: user, UserName: user, ApiKey: process.env.NAMECHEAP_API_KEY!.trim(), ClientIp: clientIp,
    Command: name, ...parameters,
  });
  const xml = await text(`https://api.namecheap.com/xml.response?${params}`);
  // Never include the URL, XML parse errors or upstream descriptions in diagnostics.
  if (!/<!DOCTYPE/i.test(xml)) {
    try {
      const payload = parser.parse(xml, true)?.ApiResponse;
      if (payload?.['@_Status'] === 'OK' && payload.CommandResponse?.['@_Type'] === name &&
          !payload.Errors?.Error) return payload.CommandResponse;
    } catch { /* treat malformed XML like any other invalid response */ }
  }
  throw new Error('Namecheap returned an error or invalid XML.');
}

function parseCheck(row: Record<string, string>): CheckResult {
  const domain = row['@_Domain'];
  const available = row['@_Available'];
  if (row['@_ErrorNo'] !== '0' || !['true', 'false'].includes(available)) {
    return result(domain, 'failed', 'registrar', 'Namecheap returned a per-domain error or invalid availability.');
  }
  if (available === 'false') return result(domain, 'unavailable', 'registrar', 'Unavailable at Namecheap.');
  if (row['@_IsPremiumName'] !== 'true') {
    return result(domain, 'available', 'registrar', 'Namecheap reports availability without a per-domain price.');
  }
  const eap = money(row['@_EapFee']);
  const icann = money(row['@_IcannFee']);
  const registration = money(row['@_PremiumRegistrationPrice']);
  const restricted = eap != null && eap > 0;
  // The XML method does not specify the priced term for premium names.
  return result(domain, restricted ? 'restricted' : 'premium', 'registrar',
    restricted ? 'Namecheap API excludes premium EAP registration.' : 'Namecheap premium name.',
    registration ? {
      currency: 'USD',
      reportedAmount: registration,
      premium: true,
      renewalCost: money(row['@_PremiumRenewalPrice']) || undefined,
      transferCost: money(row['@_PremiumTransferPrice']) || undefined,
      mandatoryFees: icann != null && eap != null ? icann + eap : undefined,
      note: 'Premium registration amount. Term and fee inclusion are unspecified.',
    } : undefined);
}

export const namecheap = defineProvider({
  id: 'namecheap',
  name: 'Namecheap',
  upstream: 'namecheap',
  credentials: ['NAMECHEAP_API_USER', 'NAMECHEAP_API_KEY', 'NAMECHEAP_CLIENT_IP'],
  batchSize: 50,
  quotes: true,
  rateLimits: [
    { units: 'requests', limit: 50, windowMs: 60_000 },
    { units: 'requests', limit: 700, windowMs: 3_600_000 },
    { units: 'requests', limit: 8000, windowMs: 86_400_000 },
  ],
  estimateCacheMs: 3_600_000,
  notes: ['Requires API access and an allowlisted IPv4 address. Drop catching is prohibited.',
    'The XML check does not specify a registry freshness guarantee.'],
  async check(domains) {
    const response = await command('namecheap.domains.check', { DomainList: domains.join(',') });
    return list(response.DomainCheckResult).filter(row => typeof row?.['@_Domain'] === 'string').map(parseCheck);
  },
  async estimate(tld) {
    if (tld.length > 20) return null; // ProductName limit
    const response = await command('namecheap.users.getPricing', {
      ProductType: 'DOMAIN', ProductCategory: 'DOMAINS', ProductName: tld.toUpperCase(),
    });
    const products = list(response.UserGetPricingResult?.ProductType)
      .find(group => group?.['@_Name'] === 'DOMAIN');
    const annual = (action: string): Record<string, string> | undefined => {
      const category = list(products?.ProductCategory).find(group => group?.['@_Name'] === action);
      const product = list(category?.Product).find(item => item?.['@_Name']?.toLowerCase() === tld);
      return list(product?.Price).find(row => row?.['@_DurationType'] === 'YEAR' && row['@_Duration'] === '1');
    };
    const price = annual('REGISTER');
    const registrationCost = money(price?.['@_Price']);
    if (!price || registrationCost == null) return null;
    const currency = price['@_Currency'] || 'UNKNOWN';
    const amount = (row?: Record<string, string>) => row?.['@_Currency'] === currency ? money(row['@_Price']) : undefined;
    const regular = money(price['@_RegularPrice']);
    return {
      registrationCost, currency, minimumRegistrationYears: 1,
      renewalCost: amount(annual('RENEW')), transferCost: amount(annual('TRANSFER')),
      promotion: regular != null && registrationCost < regular ? 'Below the regular catalog price' : undefined,
      note: 'Namecheap one-year catalog estimate.',
    };
  },
});
