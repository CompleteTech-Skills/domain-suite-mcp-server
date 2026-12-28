import { TtlCache } from '../cache.js';
import { splitDomain } from '../domain-utils.js';
import { json, readText, request } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { currency, post } from './resellers/common.js';

// https://developers.virtualname.net/ — v1, Extensions and Domain availability for registration.
// Use the published JSON format suffix. The POST only reads availability.
const api = 'https://api.virtualname.net/v1/domains/';
const headers = () => ({ 'X-TCpanel-Token': process.env.VIRTUALNAME_TOKEN! });
const extensions = new TtlCache<Record<string, unknown>>(60_000, 1);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export const providers: SearchProvider[] = [
  defineProvider({
    id: 'virtualname', name: 'Virtualname', upstream: 'tecnocratica',
    credentials: ['VIRTUALNAME_TOKEN'], batchSize: 3, requestsPerBatch: 1,
    // Use a single conservative cap for the two separate GET and POST windows.
    rateLimits: [{ units: 'requests', limit: 1000, windowMs: 3_600_000 }],
    notes: ['Registry freshness is unspecified. Account extension tables are annual rates per selected term.'],
    async check(domains) {
      const rows: unknown = await json(api + 'domains/register/available.json', post({ domains }, headers()));
      if (!object(rows)) throw new Error('Invalid Virtualname response');
      return Object.entries(rows).map(([name, value]) => {
        if (typeof value !== 'boolean') return result(name, 'failed', 'registrar', 'Invalid availability flag');
        return result(name, value ? 'available' : 'unavailable', 'registrar', 'Registrar availability flag');
      });
    },
    async estimate(tld) {
      const data = await extensions.getOrLoad('extensions', async () => {
        const rows: unknown = await json(api + 'extensions.json', { headers: headers() });
        if (!object(rows)) throw new Error('Invalid extension table');
        return rows;
      });
      const extension = data[tld];
      if (!object(extension) || !object(extension.pricing)) return null;
      const { register, renew, transfer } = extension.pricing;
      if (!object(register)) return null;
      const term = Object.keys(register).filter(key => /^[1-9]\d*$/.test(key)).map(Number)
        .filter(Number.isSafeInteger).sort((a, b) => a - b)[0];
      const rate = money(register[term]);
      if (!term || rate === undefined) return null;
      return {
        currency: currency(extension.currency), minimumRegistrationYears: term,
        registrationCost: rate, totalInitialCost: money(Number((rate * term).toFixed(8))),
        renewalCost: object(renew) ? money(renew[1]) : undefined,
        transferCost: object(transfer) ? money(transfer[1]) : undefined,
        note: 'Account extension estimate at the shortest listed term. Actual name price and fees unknown.',
      };
    },
  }),
  // https://console.openapi.com/oas/en/domains.openapi.json — GET /check/{domain}
  // The negative answer is a specific precondition response. A generic 412
  // or a message referring to a different name has no evidentiary value.
  defineProvider({
    id: 'openapi-it', name: 'Openapi .it Domains', upstream: 'registro-it',
    credentials: ['OPENAPI_IT_TOKEN'], batchSize: 1, bulk: false, metered: true,
    rateLimits: [{ units: 'requests', limit: 1440, windowMs: 86_400_000 }],
    notes: ['Direct .it registrations only. Free allowance is shared with other consumers of the account.'],
    async check([domain]) {
      const { sld, tld } = splitDomain(domain);
      if (tld !== 'it' || sld.startsWith('xn--')) {
        return [result(domain, 'unsupported', 'registry', 'Only direct ASCII .it names supported')];
      }
      const response = await request('https://domains.altravia.com/check/' + domain, {
        headers: { Authorization: 'Bearer ' + process.env.OPENAPI_IT_TOKEN! },
      }, [412]);
      const body: unknown = JSON.parse(await readText(response));
      if (object(body)) {
        if (response.status === 200 && body.success === true && body.error === null &&
          Array.isArray(body.data) && body.data.length === 0 &&
          body.message === "Greeting OK. Login OK. Domain '" + domain + "' is available. Logout OK.") {
          return [result(domain, 'available', 'registry', 'Real-time .it registration check')];
        }
        if (response.status === 412 && body.success === false && body.error === 202 && body.data === null &&
          (body.message === "Domain '{" + domain + "}' is NOT available." ||
           body.message === "Domain '" + domain + "' is NOT available.")) {
          return [result(domain, 'unavailable', 'registry', 'Registry reported unavailable')];
        }
      }
      return [result(domain, 'failed', 'registry', 'Unexpected Openapi result')];
    },
  }),
];
