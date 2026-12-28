import { readFileSync, readdirSync } from 'node:fs';
import { bulkProviders, providers } from '../src/registry.js';
import { capabilities } from '../src/providers/base.js';

export interface Entry {
  id: string;
  operator: string;
  aliases: string[];
  upstream: string;
  checked: string;
  decision: 'implemented' | 'blocked' | 'excluded' | 'duplicate';
  paths: string[];
  tests: string[];
  links: string[];
  capabilities: string[];
  env: string[];
  batchSize: number | string;
  verification: string;
  reason: string;
  unblock: string;
}

export function readJson(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export const groups = readdirSync('docs/providers').filter(f => f.endsWith('.json')).sort()
  .map(file => ({
    file, entries: readJson('docs/providers/' + file) as Entry[],
  }));
export const entries = groups.flatMap(g => g.entries);

// Different access paths and products from one service count once. A different
// commercial reseller on the same backend can offer a different contract.
export const alternatives: Record<string, string[]> = {
  namecheap: ['namecheap-mcp', 'namecheap-auctions'],
  godaddy: ['godaddy-mcp', 'godaddy-auctions', 'godaddy-inventory'],
  spaceship: ['spaceship-mcp'], gandi: ['gandi-rpc'], rocketprovide: ['rocketprovide-mcp'],
  dnsimple: ['dnsimple-research'], nymwell: ['nymwell-lookup'],
  checknewbrands: ['checknewbrands-business'], 'dns-belgium': ['epp-dns-belgium'],
  internetnz: ['internetnz-whois', 'epp-internetnz'], 'norid-das': ['epp-norid'],
  'punktum-das': ['epp-punktum'], internetstiftelsen: ['epp-internetstiftelsen'],
  'epp-afnic': ['afnic-open-data'], 'epp-cznic': ['cznic-rdap'], 'epp-zarc': ['zarc'],
  'epp-nic-chile': ['nic-chile'], 'registro-br': ['epp-registro-br'], 'registro-it': ['epp-registro-it'],
  'epp-nask': ['nask-deleted', 'nask-rdap'], 'epp-jprs': ['jprs'], switch: ['switch-rdap'],
  'dns-lu': ['epp-dns-lu', 'dns-lu-whois'], 'epp-nominet': ['epp-nominet-dragon'], tcinet: ['tcinet-su'],
  'tencent-cloud': ['tencent-intl'], tpp: ['tpp-legacy'], dbrij: ['dbrij-partner'], vnwho: ['who-vn'],
  xxapi: ['xxapi-realtime'], 'west-cn': ['west-cn-v4'], domai: ['domai-basic'], 'pscloud-kz': ['pscloud-kz-rpc'], scaleway: ['scaleway-public'],
  ascio: ['ascio-batch'], eurodns: ['eurodns-agent'], bulksearch: ['bulksearch-dropping'],
  impakt: ['impakt-rapidapi'], joker: ['joker-das'], ex2: ['ex2-account'],
  'unique-domains': ['unique-domains-investor'], dynadot: ['dynadot-auctions'],
  atom: ['atom-market', 'atom-auctions', 'atom-mcp', 'atom-generator'], catchdoms: ['catchdoms-pro'],
  atakdomain: ['atakdomain-mcp'], domainnameapi: ['domainnameapi-public'],
  'arabyhost-mcp': ['arabyhost-reseller'], unstoppable: ['unstoppable-reseller'], namefi: ['namefi-search'],
  sedo: ['sedo-partner'], dropcatch: ['dropcatch-drops'], metaregistrar: ['epp-metaregistrar'],
  'realtime-register': ['realtime-adac'],
};

function totals(rows: Entry[]) {
  const count = (decision: string) => rows.filter(c => c.decision === decision).length;
  return { screened: rows.length, adapters: count('implemented'), blocked: count('blocked'),
    excluded: count('excluded'), duplicate: count('duplicate') };
}

export function index() {
  const counts = totals(entries);
  const folded = Object.values(alternatives).flat().length;
  const sources = readdirSync('docs/sources').filter(f => f.endsWith('.json')).sort();
  const byUpstream = new Map<string, string[]>();
  const byCapability: Record<string, number> = {};
  for (const p of providers.values()) {
    for (const op of capabilities(p)) byCapability[op] = (byCapability[op] ?? 0) + 1;
    const key = p.upstream === 'iana-rdap' ? 'rdap' : p.upstream;
    const related = byUpstream.get(key) ?? [];
    byUpstream.set(key, [...related, p.id]);
  }
  return {
    schema: 1, checked: [...new Set(entries.map(e => e.checked))].sort(),
    scope: 'Contract decisions in shards, excluding raw directory hints. Paths are relative to docs/.',
    counts: { ...counts, folded, implemented: counts.adapters - folded,
      distinct: counts.screened - counts.duplicate - folded, bulkAdapters: bulkProviders().length,
      capabilities: Object.values(byCapability).reduce((n, count) => n + count, 0), byCapability },
    verification: { fixture: entries.filter(e => e.verification === 'fixture').length,
      documentation: entries.filter(e => e.verification === 'documentation').length, sandbox: 0, production: 0 },
    alternatives,
    sharedUpstreams: Object.fromEntries([...byUpstream].filter(([, ids]) => ids.length > 1)),
    queue: 'sources/directory-queue.jsonl',
    sources: sources.map(f => 'sources/' + f),
    shards: groups.map(({file, entries: rows}) => ({
      path: 'providers/' + file, source: 'sources/' + file, ...totals(rows),
    })),
  };
}

function setup() {
  const bulk = new Map(bulkProviders().map(p => [p.id, p]));
  const path = new Map(groups.flatMap(g => g.entries.map(c => [c.id, g.file] as const)));
  const lines = [
    '# Provider setup', '',
    'Generated by `npm run sync:catalog`. Each ID links to the source-backed contract, fees, access requirements and restrictions. Check terms before enabling any service.',
    '',
    'MCP limits come from the adapter. CLI lists the maximum bridge or native check batch. A dash means no inventory screening in the CLI. Python checks RDAP, Porkbun and Cloudflare directly. Optional settings can be required for specific operations. See the [usage guide](../README.md#provider-selection).',
    '',
    '| Provider ID | MCP capabilities | MCP batch | CLI batch | Additional opt-in | Required settings | Other settings |',
    '|---|---|---:|---:|---|---|---|',
  ];
  for (const id of [...providers.keys()].sort()) {
    const p = providers.get(id)!;
    const format = (items: string[]) => items.map(s => '`' + s + '`').join(' ') || '–';
    const access = [p.metered ? 'metered' : p.suggestMetered ? 'metered suggestions' : '',
      p.explicitOnly ? 'explicit names' : '', p.suggest ? 'brief for suggestions' : ''].filter(Boolean).join(', ');
    const columns = ['[`' + id + '`](providers/' + path.get(id) + ')', capabilities(p).join(', '),
      p.check ? p.batchSize : '–', id === 'rdap' ? 1 : bulk.get(id)?.batchSize ?? '–', access || '–', format(p.credentials), format(p.optional ?? [])];
    lines.push('| ' + columns.join(' | ') + ' |');
  }
  return lines.join('\n') + '\n';
}

function environment() {
  const lines = [
    '# Default provider allowlist. Add opted-in IDs from docs/provider-setup.md.',
    'DOMAIN_PROVIDERS=rdap,porkbun,namecheap,cloudflare',
    '# Metered access also requires explicit selection in the request.',
    'DOMAIN_METERED_PROVIDERS=',
    '# Set true to allow sharing briefs with enabled suggestion and keyword services.',
    'DOMAIN_SHARE_BRIEF=false',
    '# Optionally narrow the compiled MCP tool pins with comma-separated provider/tool pairs.',
    '# DOMAIN_MCP_TOOLS=',
    'DEFAULT_TLDS=com,ai,dev,io,app,co',
    '# Live mode can submit a billable order. Keep disabled for research.',
    'DOMAIN_PURCHASE_MODE=disabled',
    'DOMAIN_USER_AGENT=complete-tech-domain-suite/0.1.0',
    'MCP_HOST=127.0.0.1',
    'MCP_PORT=3015',
    '',
    '# Optional credentials for the default providers',
    'CLOUDFLARE_ACCOUNT_ID=', 'CLOUDFLARE_API_TOKEN=', 'NAMECHEAP_API_KEY=',
    'NAMECHEAP_API_USER=', 'NAMECHEAP_CLIENT_IP=', 'PORKBUN_API_KEY=', 'PORKBUN_SECRET_API_KEY=',
    '',
    '# Additional provider settings. Uncomment only what you use. See docs/provider-setup.md.',
    '# Generated from the registry by npm run sync:catalog.',
  ];
  const seen = new Set(lines.map(line => line.split('=')[0]));
  for (const id of [...providers.keys()].sort()) {
    const p = providers.get(id)!;
    const keys = [...p.credentials, ...p.optional ?? []].filter(key => !seen.has(key));
    if (!keys.length) continue;
    lines.push('# ' + id);
    for (const key of keys) { seen.add(key); lines.push('# ' + key + '='); }
  }
  return lines.join('\n') + '\n';
}

export function generated() {
  return new Map([
    ['docs/catalog.json', JSON.stringify(index(), null, 2) + '\n'],
    ['docs/provider-setup.md', setup()],
    ['.env.example', environment()],
  ]);
}
