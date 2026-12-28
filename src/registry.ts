import { providers as legacy } from './providers/legacy.js';
import { providers as mcp } from './providers/mcp.js';
import { providers as cloud } from './providers/cloud.js';
import { providers as additional } from './providers/additional.js';
import { providers as afghanistan } from './providers/afghanistan.js';
import { providers as asia } from './providers/asia.js';
import { providers as axelname } from './providers/axelname.js';
import { providers as baidu } from './providers/baidu.js';
import { providers as branding } from './providers/branding.js';
import { providers as directories } from './providers/directories.js';
import { providers as epp } from './providers/epp.js';
import { providers as euRegistry } from './providers/eu-registry.js';
import { providers as followup } from './providers/followup.js';
import { providers as hostingMore } from './providers/hosting-more.js';
import { providers as hosting } from './providers/hosting.js';
import { providers as hostsAbc1 } from './providers/hosts-abc1.js';
import { providers as hostsAbc3 } from './providers/hosts-abc3.js';
import { providers as hostsD1 } from './providers/hosts-d1.js';
import { providers as hostsEi1 } from './providers/hosts-ei1.js';
import { providers as hostsJn1 } from './providers/hosts-jn1.js';
import { providers as hostsJn2 } from './providers/hosts-jn2.js';
import { providers as hostsJn3 } from './providers/hosts-jn3.js';
import { providers as hostsOr1 } from './providers/hosts-or1.js';
import { providers as hostsOr2 } from './providers/hosts-or2.js';
import { providers as hostsSz1 } from './providers/hosts-sz1.js';
import { providers as hostsSz2 } from './providers/hosts-sz2.js';
import { providers as hostsSz3 } from './providers/hosts-sz3.js';
import { providers as icannAbc } from './providers/icann-abc.js';
import { providers as icannD } from './providers/icann-d.js';
import { providers as icannEi } from './providers/icann-ei.js';
import { providers as icannJn } from './providers/icann-jn.js';
import { providers as icannOr } from './providers/icann-or.js';
import { providers as icannSz } from './providers/icann-sz.js';
import { providers as independent } from './providers/independent.js';
import { providers as indirect } from './providers/indirect.js';
import { providers as locales } from './providers/locales.js';
import { providers as marketMore } from './providers/market-more.js';
import { providers as mcpData } from './providers/mcp-data.js';
import { providers as mcpGap1 } from './providers/mcp-gap1.js';
import { providers as mcpGap2 } from './providers/mcp-gap2.js';
import { providers as mcpGap3 } from './providers/mcp-gap3.js';
import { providers as mcpMarket } from './providers/mcp-market.js';
import { providers as mcpMore } from './providers/mcp-more.js';
import { providers as mcpOss } from './providers/mcp-oss.js';
import { providers as mcpReg } from './providers/mcp-reg.js';
import { providers as ossRetail } from './providers/oss-retail.js';
import { providers as poland } from './providers/poland.js';
import { providers as regional } from './providers/regional.js';
import { providers as registrars } from './providers/registrars.js';
import { providers as registryTail } from './providers/registry-tail.js';
import { providers as repeatAe } from './providers/repeat-ae.js';
import { providers as repeatFn } from './providers/repeat-fn.js';
import { providers as repeatOz } from './providers/repeat-oz.js';
import { providers as repeatRoots } from './providers/repeat-roots.js';
import { providers as resale } from './providers/resale.js';
import { providers as resellers } from './providers/resellers.js';
import { providers as sdk } from './providers/sdk.js';
import { providers as tpp } from './providers/tpp.js';
import type { SearchProvider } from './providers/base.js';

export function registry(entries: SearchProvider[]) {
  const result = new Map<string, SearchProvider>();
  for (const provider of entries) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(provider.id) || result.has(provider.id) ||
      !Number.isInteger(provider.batchSize) || provider.batchSize < 1) {
      throw new Error('Invalid or duplicate provider definition');
    }
    result.set(provider.id, provider);
  }
  return result;
}

export const providers = registry([
  ...legacy,
  ...mcp,
  ...cloud,
  ...additional,
  ...afghanistan,
  ...asia,
  ...axelname,
  ...baidu,
  ...branding,
  ...directories,
  ...epp,
  ...euRegistry,
  ...followup,
  ...hostingMore,
  ...hosting,
  ...hostsAbc1,
  ...hostsAbc3,
  ...hostsD1,
  ...hostsEi1,
  ...hostsJn1,
  ...hostsJn2,
  ...hostsJn3,
  ...hostsOr1,
  ...hostsOr2,
  ...hostsSz1,
  ...hostsSz2,
  ...hostsSz3,
  ...icannAbc,
  ...icannD,
  ...icannEi,
  ...icannJn,
  ...icannOr,
  ...icannSz,
  ...independent,
  ...indirect,
  ...locales,
  ...marketMore,
  ...mcpData,
  ...mcpGap1,
  ...mcpGap2,
  ...mcpGap3,
  ...mcpMarket,
  ...mcpMore,
  ...mcpOss,
  ...mcpReg,
  ...ossRetail,
  ...poland,
  ...regional,
  ...registrars,
  ...registryTail,
  ...repeatAe,
  ...repeatFn,
  ...repeatOz,
  ...repeatRoots,
  ...resale,
  ...resellers,
  ...sdk,
  ...tpp,
]);

export function bulkProviders() {
  return Array.from(providers.values())
    .filter(p => p.check && (p.batchSize > 1 || p.bulk === true) && p.bulk !== false)
    .map(p => ({
      id: p.id, upstream: p.upstream, batchSize: p.metered ? Math.min(50, p.batchSize) : p.batchSize, credentials: [...p.credentials, ...p.bulkCredentials ?? []],
      optional: [...(p.optional ?? []).filter(key => !p.bulkCredentials?.includes(key)), 'DOMAIN_MCP_TOOLS'], rateLimits: p.rateLimits,
      requestsPerBatch: p.requestsPerBatch, requestsPerDomain: p.requestsPerDomain,
      minIntervalMs: p.minIntervalMs, metered: p.metered, concurrency: p.concurrency,
    })).sort((a, b) => a.id.localeCompare(b.id));
}
