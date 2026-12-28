import { z } from 'zod';
import { TtlCache } from '../cache.js';
import { normalizeDomain } from '../domain-utils.js';
import { json, ProviderError, request } from '../http.js';
import { defineProvider, result, type CheckResult } from './base.js';
import { readPayload } from './legacy/common.js';

const bootstrapUrl = 'https://data.iana.org/rdap/dns.json';
const cache = new TtlCache<Map<string, URL>>(60 * 60 * 1000);
const Bootstrap = z.object({
  services: z.array(z.tuple([z.array(z.string()), z.array(z.string())])),
});

// Public policies linked in the catalog. Only timestamps are retained. A
// shared egress address can hit these limits before a single process does.
const limits = new Map([
  ['is', { limit: 50, windowMs: 30 * 60_000, times: [] as number[] }],
  ['ie', { limit: 100, windowMs: 24 * 3_600_000, times: [] as number[] }],
]);

async function bootstrap(): Promise<Map<string, URL>> {
  const parsed = Bootstrap.safeParse(await json(bootstrapUrl));
  if (!parsed.success) throw new Error('Invalid RDAP bootstrap');
  const servers = new Map<string, URL>();
  for (const [suffixes, bases] of parsed.data.services) {
    for (const base of bases) {
      if (!URL.canParse(base)) continue;
      const url = new URL(base);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue;
      if (!url.pathname.endsWith('/')) url.pathname += '/';
      for (const suffix of suffixes) servers.set(suffix.toLowerCase(), url);
      break;
    }
  }
  if (!servers.size) throw new Error('No secure RDAP services in bootstrap');
  return servers;
}

export const rdap = defineProvider({
  id: 'rdap',
  name: 'RDAP',
  upstream: 'iana-rdap',
  credentials: [],
  batchSize: 1,
  notes: ['Public registry lookups. A missing RDAP object cannot confirm availability.'],
  async check([domain]): Promise<CheckResult[]> {
    const servers = await cache.getOrLoad(bootstrapUrl, bootstrap);
    // RFC 9224 §4 requires the longest label-wise suffix match.
    const labels = domain.split('.');
    let server: URL | undefined;
    while (labels.length && !server) {
      server = servers.get(labels.join('.'));
      labels.shift();
    }
    if (!server) return [result(domain, 'unsupported', 'rdap', 'No HTTPS RDAP service in the IANA bootstrap.')];

    return lookupRdap(domain, server);
  },
});

export async function lookupRdap(
  domain: string,
  server: URL,
  { prefix = 'domain/', userAgent }: { prefix?: 'domain/' | ''; userAgent?: string } = {},
): Promise<CheckResult[]> {
  if (server.protocol !== 'https:' || server.username || server.password) throw new Error('Invalid RDAP base.');
  const policy = limits.get(domain.split('.').at(-1)!);
  if (policy) {
    const now = Date.now();
    policy.times = policy.times.filter(t => t > now - policy.windowMs);
    if (policy.times.length >= policy.limit) {
      throw new ProviderError('RDAP operator limit reached', undefined,
        Math.ceil((policy.times[0] + policy.windowMs - now) / 1000));
    }
    policy.times.push(now);
  }
  const response = await request(new URL(prefix + domain, server).href, {
    headers: { Accept: 'application/rdap+json, application/json', ...(userAgent && { 'User-Agent': userAgent }) },
  }, [404], { retry: !policy });
  const data = await readPayload(response);
  const upstream = server.hostname;
  if (response.status === 404 && data?.errorCode === 404) {
    return [{ ...result(domain, 'unknown', 'rdap', 'No matching registration object (RDAP 404).'), upstream }];
  }
  if (response.status === 200 && data?.objectClassName === 'domain' && !data.errorCode &&
      typeof data.ldhName === 'string' && normalizeDomain(data.ldhName) === domain) {
    return [{ ...result(domain, 'registered', 'rdap', 'Matching registry RDAP domain object.'), upstream }];
  }
  return [{ ...result(domain, 'failed', 'rdap', 'Unexpected RDAP response or mismatched object.'), upstream }];
}
