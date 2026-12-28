import type {
  AvailabilityStatus, Capability, Evidence, Listing, Price, PriceQuote, PurchaseMode, RegistrationResult,
} from '../types.js';

export interface CheckResult {
  domain: string;
  status: AvailabilityStatus;
  evidence: Evidence;
  note: string;
  quote?: Price;
  upstream?: string;
  checkedAt?: string;
}

export interface SearchProvider {
  id: string;
  name: string;
  upstream: string;
  credentials: string[];
  optional?: string[];
  batchSize: number;
  notes?: string[];
  metered?: boolean;
  /** False if the service forbids automated inventory screening. */
  bulk?: boolean;
  bulkCredentials?: string[];
  suggestCredentials?: string[];
  suggestCost?: boolean;
  suggestMetered?: boolean;
  suggestionCredit?(domain: string): string;
  explicitOnly?: boolean;
  /** TLD-only price lists that permit lookups independently of exact-name restrictions. */
  independentCatalog?: boolean;
  minIntervalMs?: number;
  concurrency?: number;
  maxRequests?: number;
  cacheMs?: number;
  estimateCacheMs?: number;
  rateLimits?: { units: 'domains' | 'requests'; limit: number; windowMs: number }[];
  publicEstimate?: boolean;
  publicSuggest?: boolean;
  /** Conservative wire requests for a checkpointed check batch with request quotas. */
  requestsPerBatch?: number;
  requestsPerDomain?: number;
  quotes?: boolean;
  estimates?: boolean;
  check?(domains: string[]): Promise<CheckResult[]>;
  estimate?(tld: string): Promise<Price | Price[] | null>;
  suggest?(query: string, tlds: string[], limit: number): Promise<string[]>;
  resale?(query: string, tlds: string[], limit: number): Promise<Listing[]>;
  canRegister?(quote: PriceQuote): boolean;
  register?(domain: string, quote: PriceQuote, mode: PurchaseMode): Promise<RegistrationResult>;
}

export function defineProvider(provider: SearchProvider): SearchProvider {
  return provider;
}

export function capabilities(provider: SearchProvider): Capability[] {
  const supported: Capability[] = [];
  if (provider.check) {
    supported.push('check');
    if (provider.batchSize > 1) supported.push('batch');
    if (provider.quotes) supported.push('quote');
  }
  if (provider.estimate || provider.estimates) supported.push('estimate');
  if (provider.suggest) supported.push('suggest');
  if (provider.resale) supported.push('resale');
  return supported;
}

export function result(domain: string, status: AvailabilityStatus, evidence: Evidence,
  note: string, quote?: Price): CheckResult {
  return { domain, status, evidence, note, quote };
}

export function money(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === 'number' && value >= 0 && Number.isFinite(value) &&
    value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}
