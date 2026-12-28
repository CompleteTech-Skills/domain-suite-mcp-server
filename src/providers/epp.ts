import { readFile } from 'node:fs/promises';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, ProviderError } from '../http.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from './base.js';
import { checkSession, CZ_DOMAIN, DOMAIN, EE_DOMAIN, FEE_05, FEE_09, type Element } from './epp/session.js';
import { chargeQuote, feeQuote, premiumClass } from './epp/prices.js';

export interface Profile {
  id: string;
  name: string;
  upstream?: string;
  /** Explicit zone pin needed where each zone has a separate endpoint. */
  zones?: string[];
  suffixes?: string[];
  host?: string;
  port?: number;
  mtls?: boolean | 'optional';
  batch?: number;
  domainUri?: string;
  objectUris?: string[];
  price?: 'fees' | 'charges';
  feeDraft?: string;
  limits?: SearchProvider['rateLimits'];
}

// Production services only. Missing hosts are private onboarding settings.
// Never choose a service, address or credential set from a requested name.
const profiles: Profile[] = [
  { id: 'dns-belgium', name: 'DNS Belgium', suffixes: ['be'], host: 'epp.registry.be', port: 33128,
    limits: [{ units: 'requests', limit: 360, windowMs: 60_000 }] },
  { id: 'nominet', name: 'Nominet UK', suffixes: ['uk', 'co.uk', 'org.uk', 'me.uk', 'net.uk', 'ltd.uk', 'plc.uk', 'sch.uk'],
    host: 'epp.nominet.org.uk' },
  { id: 'nominet-dragon', name: 'Nominet Dragon', upstream: 'nominet', zones: ['wales', 'cymru', 'gov.uk', 'pn'],
    host: '{zone}.epp.nominet.uk', mtls: true, price: 'fees' },
  { id: 'internetnz', name: 'InternetNZ', suffixes: ['nz'], host: 'epp.irs.net.nz', mtls: true, batch: 15, price: 'fees', feeDraft: FEE_09 },
  { id: 'norid', name: 'Norid', suffixes: ['no'], host: 'epp.norid.no',
    limits: [{ units: 'domains', limit: 500, windowMs: 86_400_000 }] },
  { id: 'punktum', name: 'Punktum dk', suffixes: ['dk'], host: 'epp.dk-hostmaster.dk' },
  { id: 'internetstiftelsen', name: 'Internetstiftelsen', zones: ['se', 'nu'], host: 'epp.iis.{zone}', mtls: true,
    limits: [{ units: 'domains', limit: 120, windowMs: 60_000 }] },
  { id: 'afnic', name: 'Afnic', zones: ['fr', 're', 'pm', 'yt', 'wf', 'tf'], host: 'epp.nic.{zone}', mtls: true, price: 'fees', batch: 1 },
  { id: 'cznic', name: 'CZ.NIC FRED', suffixes: ['cz'], host: 'epp.nic.cz', mtls: true, domainUri: CZ_DOMAIN },
  { id: 'eis', name: 'Estonian Internet Foundation', suffixes: ['ee'], host: 'reg.internet.ee', mtls: true, domainUri: EE_DOMAIN, batch: 1 },
  { id: 'verisign', name: 'Verisign SRS', zones: ['com', 'net', 'cc'], mtls: true },
  { id: 'centralnic', name: 'CentralNic Registry', upstream: 'centralnic-registry', zones: [], mtls: true, price: 'fees', feeDraft: FEE_05 },
  { id: 'identity-digital', name: 'Identity Digital', zones: [], mtls: true, price: 'charges' },
  { id: 'zarc', name: 'ZARC', zones: ['co.za', 'org.za', 'net.za', 'web.za'], mtls: true },
  { id: 'hkirc', name: 'HKIRC', suffixes: ['hk', 'xn--j6w193g'], mtls: 'optional', batch: 1 },
  { id: 'sgnic', name: 'SGNIC', suffixes: ['sg'], mtls: 'optional', batch: 1 },
  { id: 'vnnic', name: 'VNNIC', suffixes: ['vn'], mtls: true, batch: 10 },
  { id: 'nic-chile', name: 'NIC Chile', suffixes: ['cl'], host: 'registry.nic.cl', mtls: true },
  { id: 'registro-br', name: 'Registro.br', suffixes: ['br'], mtls: true },
  { id: 'google-registry', name: 'Google Registry Nomulus', zones: [], mtls: true, batch: 50, price: 'fees' },
  { id: 'tango', name: 'TANGO Registry Services', zones: [], mtls: true, price: 'fees' },
  { id: 'core', name: 'CORE Association', zones: [], mtls: true, price: 'fees' },
  { id: 'godaddy-registry', name: 'GoDaddy Registry', zones: [], mtls: true, price: 'fees' },
  // Active gTLD backends declaring RFC 5731 and RFC 5734 in their public
  // registry service provider filings. Pin the assigned production service.
  { id: 'teleinfo', name: 'Beijing Tele-info', zones: ['xn--vuq861b'], mtls: true, price: 'fees' },
  { id: 'gmo-registry', name: 'GMO Registry', zones: [], mtls: true, price: 'fees' },
  { id: 'zdns', name: 'ZDNS', zones: [], mtls: true, price: 'fees' },
  { id: 'jprs', name: 'JPRS', zones: ['jprs'], mtls: true },
  { id: 'lemarit', name: 'LEMARIT', zones: ['aco', 'gea', 'schaeffler'], mtls: true, price: 'fees' },
  { id: 'ryce', name: 'RyCE DNSA', zones: ['cologne', 'koeln', 'tirol', 'wien'], mtls: true, price: 'fees' },
  { id: 'saiyu', name: 'Saiyu Technology', zones: ['xn--xhq521b', 'xn--1qqw23a'], mtls: true },
  { id: 'sidn-business', name: 'SIDN Business', zones: ['amsterdam'], mtls: true, price: 'fees' },
  { id: 'tldbox', name: 'tldbox', zones: ['berlin', 'hamburg', 'versicherung', 'ikano'], mtls: true, price: 'fees' },
  { id: 'tucows-registry', name: 'Tucows Registry Services', zones: [], mtls: true, price: 'fees' },
  { id: 'whois-corp', name: 'WHOIS Corp.', zones: ['samsung'], mtls: true },
  { id: 'registry-co', name: '.CO Registry', upstream: 'centralnic-registry', suffixes: ['co'],
    host: 'epp.registry.co', mtls: 'optional', price: 'fees', batch: 50,
    limits: [{ units: 'requests', limit: 1, windowMs: 1000 }] },
];

export function parseChecks(response: Element, profile: Profile, names: string[]): CheckResult[] {
  const uri = profile.domainUri ?? DOMAIN;
  const data = response.one('resData')?.one('chkData', uri);
  if (!data) throw new ProviderError('Missing EPP check data');
  const ext = response.one('extension');
  const checks: CheckResult[] = [];
  for (const cd of data.all('cd', uri)) {
    const node = cd.one('name', uri);
    if (!node || node.children.length) continue;
    let domain: string;
    try { domain = normalizeDomain(node.text.trim()); }
    catch { continue; } // The manager reports omissions. Preserve the valid rows in this batch.
    if (!names.includes(domain)) continue;
    const avail = node.attr('avail');
    if (avail === '1' || avail === 'true') {
      const quote = !ext ? undefined : profile.price === 'fees' ? feeQuote(ext, domain, profile.feeDraft)
        : profile.price === 'charges' ? chargeQuote(ext, domain) : undefined;
      const premium = quote?.premium ?? (ext && premiumClass(ext, domain));
      checks.push(result(domain, premium ? 'premium' : 'available', 'registry',
        'EPP domain check indicates availability for this registrar.', quote));
    } else if (avail === '0' || avail === 'false') {
      const reason = cd.one('reason', uri)?.text.trim() ?? '';
      const status = /^(already registered|domain exists|in use|registered|domain is registered)$/i.test(reason) ? 'registered'
        : /^(reserved|reserved a|reserved name|domain is reserved)$/i.test(reason) ? 'reserved'
        : /^(restricted|prohibited)$/i.test(reason) ? 'restricted' : 'unavailable';
      checks.push(result(domain, status, 'registry', 'EPP domain check returned ' + status + '.'));
    } else checks.push(result(domain, 'failed', 'registry', 'Missing or invalid EPP availability flag.'));
  }
  return checks;
}

export function adapter(profile: Profile): SearchProvider {
  const id = 'epp-' + profile.id;
  const prefix = id.replaceAll('-', '_').toUpperCase() + '_';
  const required = ['ID', 'PASSWORD'];
  const optional = ['CA_FILE'];
  if (!profile.host) optional.push('PORT');
  if (profile.mtls) (profile.mtls === 'optional' ? optional : required).push('CERT_FILE', 'KEY_FILE');
  if (profile.zones) required.push('ZONE');
  if (!profile.host) required.push('HOST');
  if (profile.id === 'registro-br') required.push('ORGANIZATION');
  const get = (field: string) => process.env[prefix + field] ?? '';
  const batchSize = profile.batch ?? 5;
  return defineProvider({
    id, name: profile.name + ' EPP', upstream: profile.upstream ?? profile.id,
    credentials: required.map(field => prefix + field),
    optional: optional.map(field => prefix + field),
    batchSize, maxRequests: 3, rateLimits: profile.limits, quotes: Boolean(profile.price),
    explicitOnly: true, bulk: !['registro-br', 'nominet-dragon'].includes(profile.id),
    notes: ['Authorized production registrars only. Use the documented production hostname and account for this registry.'],
    async check(domains) {
      const zone = get('ZONE').toLowerCase();
      if (profile.zones && (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(zone) ||
          (profile.id === 'centralnic' && /(?:^|\.)co$/.test(zone)) ||
          (profile.zones.length && !profile.zones.includes(zone)))) throw new ProviderError('Invalid registry zone pin');
      const host = profile.host?.replace('{zone}', zone.replaceAll('.', '-')) ?? get('HOST').toLowerCase();
      const port = profile.host ? profile.port ?? 700 : Number(get('PORT') || profile.port || 700);
      if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]+$/.test(host) ||
          /(?:^|[.-])(?:test|sandbox|testbed|demo|ote|staging|regtest)(?:$|[.-])/.test(host) ||
          !Number.isInteger(port) || port < 1 || port > 65535) throw new ProviderError('Invalid EPP production endpoint pin');
      const names: string[] = [];
      const unsupported: CheckResult[] = [];
      for (const domain of domains.map(normalizeDomain)) {
        const { tld } = splitDomain(domain);
        const supported = profile.id === 'nominet' ? profile.suffixes!.includes(tld)
          : (profile.suffixes ?? [zone]).some(suffix => tld === suffix || tld.endsWith('.' + suffix));
        if (supported) names.push(domain);
        else unsupported.push(result(domain, 'unsupported', 'registry', 'Outside the selected EPP registry.'));
      }
      if (!names.length) return unsupported;
      if (profile.mtls && !!get('CERT_FILE') !== !!get('KEY_FILE')) throw new ProviderError('Incomplete EPP certificate configuration');
      if (names.length > batchSize || required.some(field => !get(field))) throw new ProviderError('Invalid EPP configuration or batch size');
      try {
        const clientId = get('ID');
        const response = await checkSession({
          host, port,
          clientId: profile.id === 'nominet' && clientId.length === 2 ? '#' + clientId : clientId,
          password: get('PASSWORD'),
          cert: profile.mtls && get('CERT_FILE') ? await readFile(get('CERT_FILE')) : undefined,
          key: profile.mtls && get('KEY_FILE') ? await readFile(get('KEY_FILE')) : undefined,
          ca: get('CA_FILE') ? await readFile(get('CA_FILE')) : undefined,
          language: profile.id === 'vnnic' ? 'vi' : 'en',
          product: profile.id === 'verisign' ? 'dot' + zone.toUpperCase() : undefined,
          organization: profile.id === 'registro-br' ? get('ORGANIZATION') : undefined,
          fees: profile.price === 'fees', charges: profile.price === 'charges',
          requireFee: profile.id === 'registry-co',
          feeDraft: profile.feeDraft,
          afnic: profile.id === 'afnic', punktum: profile.id === 'punktum',
          norid: profile.id === 'norid', hkirc: profile.id === 'hkirc', domainUri: profile.domainUri ?? DOMAIN,
          objectUris: profile.objectUris,
        }, names);
        return unsupported.concat(parseChecks(response, profile, names));
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw new ProviderError('EPP connection or protocol failure');
      }
    },
  });
}

// NASK has a modified EPP dialect carried over HTTPS. Use the registrar's
// documented local gateway and its own credentials, never the registry login.
const nask = defineProvider({
  id: 'epp-nask', name: 'NASK via ElasticName', upstream: 'nask', batchSize: 1,
  credentials: ['EPP_NASK_USER', 'EPP_NASK_PASSWORD', 'EPP_NASK_ENVIRONMENT'],
  maxRequests: 3, explicitOnly: true, bulk: false,
  notes: ['Self-hosted ElasticName on loopback. Only enable for a verified production instance.'],
  async check([domain]) {
    if (!domain.endsWith('.pl')) return [result(domain, 'unsupported', 'registry', 'Only .pl registry names are supported.')];
    if (process.env.EPP_NASK_ENVIRONMENT !== 'prod') throw new ProviderError('Requires production ElasticName');
    const row = await json('http://127.0.0.1:9000/api/domain/check', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: process.env.EPP_NASK_USER, password: process.env.EPP_NASK_PASSWORD, domain: { name: domain } }),
    });
    if (row?.success !== true || typeof row.domain !== 'string' || typeof row.available !== 'boolean' ||
      row.mock || row.sandbox) throw new ProviderError('Invalid ElasticName check');
    return [result(row.domain, row.available ? 'available' : 'unavailable', 'registry', 'NASK EPP via local ElasticName.')];
  },
});

export const providers: SearchProvider[] = [...profiles.map(adapter), nask];
