import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';
import { normalizeDomain, normalizeTld } from '../domain-utils.js';
import { json, text } from '../http.js';
import type { AvailabilityStatus } from '../types.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { logicBoxes } from './resellers/logicboxes.js';
import { gatewaySrs } from './icann-ei/gateway.js';

const post = (payload: object): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify(payload),
});

const statuses: ReadonlyMap<string, AvailabilityStatus> = new Map([
  ['registered', 'registered'], ['alreadyRegistered', 'registered'], ['available', 'available'],
  ['nameContainsForbiddenCharacter', 'restricted'], ['suffixCannotBeRegistered', 'restricted'],
  ['suffixDoesNotExist', 'unsupported'], ['canNotCheck', 'failed'], ['unknown', 'unknown'],
]);

const httpNet = defineProvider({
  id: 'http-net', name: 'http.net', upstream: 'http-net',
  credentials: ['HTTP_NET_TOKEN'], batchSize: 10, concurrency: 1,
  notes: ['Native multi-name check. Local cap of ten names. Registry freshness is unspecified.'],
  async check(domains) {
    const reply = await json('https://partner.http.net/api/domain/v1/json/domainStatus',
      post({ authToken: process.env.HTTP_NET_TOKEN, domainNames: domains }));
    if (reply?.status !== 'success' || !Array.isArray(reply.responses)) throw new Error('DomainStatus error');
    return reply.responses.flatMap((row: unknown) => {
      const parsed = z.object({ domainName: z.string(), status: z.string() }).safeParse(row);
      if (!parsed.success) return [];
      const status = statuses.get(parsed.data.status);
      return [result(parsed.data.domainName, status ?? 'failed', 'registrar',
        status ? 'Registrar domainStatus ' + parsed.data.status : 'Unknown domainStatus value')];
    });
  },
});

const eurodns = defineProvider({
  id: 'eurodns', name: 'EuroDNS User API', upstream: 'eurodns',
  credentials: ['EURODNS_APP_ID', 'EURODNS_API_KEY'], batchSize: 10, minIntervalMs: 1050, concurrency: 1,
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 10_000 }],
  async check(domains) {
    const init = post({ domainNames: domains });
    const reply = await json('https://rest-api.eurodns.com/das/available-domain-names', {
      ...init, headers: { ...init.headers, 'X-APP-ID': process.env.EURODNS_APP_ID!, 'X-API-KEY': process.env.EURODNS_API_KEY! },
    });
    if (!Array.isArray(reply)) throw new Error('Invalid DAS response');
    return reply.flatMap(row => {
      if (typeof row?.domainName !== 'string' || typeof row.available !== 'boolean') return [];
      return [result(row.domainName, row.available ? 'available' : 'unavailable', 'registrar',
        'EuroDNS DAS status. Registry freshness is unspecified.')];
    });
  },
});

const euroParser = new XMLParser({
  ignoreAttributes: false, parseTagValue: false, processEntities: false,
  isArray: (_, path) => path === 'response.resData.domain:check.domain:cd',
});

async function euroAgent(namespace: 'domain' | 'tld', content: string) {
  const ns = 'http://www.eurodns.com/' + namespace;
  const xml = '<?xml version="1.0" encoding="UTF-8"?><request xmlns:' + namespace + '="' + ns + '">' +
    content + '</request>';
  // Agent v2 explicitly requires two layers of form encoding.
  const credentials = process.env.EURODNS_AGENT_LOGIN + ':' + process.env.EURODNS_AGENT_PASSWORD;
  const raw = await text('https://secure.api-eurodns.com:20015/v2/index.php', {
    method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(credentials).toString('base64') },
    body: new URLSearchParams({ xml: encodeURIComponent(xml) }),
  });
  if (/<!DOCTYPE/i.test(raw) || XMLValidator.validate(raw) !== true) throw new Error('Invalid Agent XML');
  const response = euroParser.parse(raw)?.response;
  if (response?.result?.['@_code'] !== '1000' || response['@_xmlns:' + namespace] !== ns ||
      !response.resData || Array.isArray(response.resData)) throw new Error('Invalid Agent response');
  return response.resData;
}

// Code 260 documents a WHOIS timeout. The interface does not identify which
// positive answers came from a live registry, so retain registrar evidence.
const agentCodes: ReadonlyMap<string, AvailabilityStatus> = new Map([
  ['100', 'available'], ['200', 'registered'], ['210', 'unsupported'], ['211', 'unsupported'],
  ['220', 'restricted'], ['230', 'restricted'], ['231', 'restricted'], ['240', 'unsupported'],
  ['250', 'unavailable'], ['251', 'unavailable'], ['252', 'unavailable'],
  ['260', 'failed'], ['300', 'failed'], ['301', 'failed'],
]);

const euroAgentApi = defineProvider({
  id: 'eurodns-agent', name: 'EuroDNS reseller', upstream: 'eurodns',
  credentials: ['EURODNS_AGENT_LOGIN', 'EURODNS_AGENT_PASSWORD'], batchSize: 10,
  concurrency: 1, minIntervalMs: 1050, rateLimits: [{ units: 'requests', limit: 10, windowMs: 10_000 }],
  notes: ['Check your agent profile for additional daily registry quotas. Use only within the assigned limits.'],
  async check(domains) {
    const names = domains.map(domain => '<domain:name>' + normalizeDomain(domain) + '</domain:name>').join('');
    const data = await euroAgent('domain', '<domain:check>' + names + '</domain:check>');
    const entries = data['domain:check']?.['domain:cd'];
    if (!Array.isArray(entries)) throw new Error('Missing Agent check rows');
    return entries.flatMap(row => {
      const domain = row?.['domain:name']?.['#text'];
      if (typeof domain !== 'string') return [];
      const code = row['domain:reason']?.['@_code'];
      const status = agentCodes.get(code);
      if (!status || row['domain:name']['@_avail'] !== String(status === 'available')) {
        return [result(domain, 'failed', 'registrar', 'Inconsistent Agent check')];
      }
      return [result(domain, status, 'registrar', 'EuroDNS Agent check code ' + code)];
    });
  },
  async estimate(tld) {
    const suffix = normalizeTld(tld);
    const data = await euroAgent('tld', '<tld:info><tld:name>' + suffix + '</tld:name></tld:info>');
    if (normalizeTld(data['tld:name']) !== suffix) throw new Error('Unexpected Agent TLD');
    const currency = data['tld:annualFee']?.['@_currency'];
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
    const readFee = (field: string) => {
      const entry = data['tld:' + field + 'Fee'];
      return entry?.['@_currency'] === currency ? money(entry['#text']) : undefined;
    };
    const annual = readFee('annual');
    const setup = readFee('setup');
    if (annual === undefined || setup === undefined) return null;
    const years = money(data['tld:minSubPeriod']);
    return {
      currency, registrationCost: Number((annual + setup).toFixed(8)),
      mandatoryFees: setup, feesIncluded: true, minimumRegistrationYears: years,
      renewalCost: readFee('renewal'), transferCost: readFee('transfer'),
      note: 'Discounted TLD catalog. First year includes setup. Individual names can differ.',
    };
  },
});

export const providers: SearchProvider[] = [
  httpNet, eurodns, euroAgentApi, gatewaySrs,
  logicBoxes('heberjahiz', 'Heberjahiz', 'HEBERJAHIZ'),
];
