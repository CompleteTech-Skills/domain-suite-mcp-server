import { z } from 'zod';
import { json, ProviderError, reportPartial } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';

const recommendations = z.array(z.unknown());
const recommendation = z.object({
  Domain: z.string(),
  status: z.string().optional(),
  bad: z.boolean().optional(),
  in_ga: z.boolean().optional(),
});

const domainsbot = defineProvider({
  id: 'domainsbot', name: 'DomainsBot Fast Name Suggestion', upstream: 'domainsbot',
  credentials: ['DOMAINSBOT_API_KEY', 'DOMAINSBOT_MCP_LICENSED'], metered: true, batchSize: 1, maxRequests: 1,
  notes: ['Requires a license permitting downstream MCP use and retention. Standard site-display terms are insufficient.',
    'Daily zone snapshots. Recheck suggestions at an independent registrar.'],
  async suggest(query, tlds, limit) {
    if (process.env.DOMAINSBOT_MCP_LICENSED !== 'true') {
      throw new ProviderError('DomainsBot downstream licensing is unconfirmed');
    }
    // Swagger v5 uses query authentication. Omit the optional end-user IP.
    const params = new URLSearchParams({
      q: query, apikey: process.env.DOMAINSBOT_API_KEY!, max_results: String(limit),
      tld_only: tlds.join(','),
    });
    const rows = recommendations.parse(await json('https://api-2445581410012.apicast.io/v5/recommend?' + params));
    return rows.flatMap(item => {
      const parsed = recommendation.safeParse(item);
      if (!parsed.success) return [];
      const { Domain, status, bad, in_ga } = parsed.data;
      if (bad || in_ga === false || (status !== undefined && status !== 'ok')) return [];
      return [Domain];
    });
  },
});

type Command = 'Domain_CheckForRegister' | 'Billing_Price_Domain';

async function dina(command: Command, params: Record<string, string>): Promise<unknown> {
  const auth = Buffer.from(process.env.DINAHOSTING_USER + ':' + process.env.DINAHOSTING_PASSWORD).toString('base64');
  const response = await json('https://dinahosting.com/special/api.php', {
    method: 'POST', headers: { Authorization: 'Basic ' + auth },
    body: new URLSearchParams({ command, responseType: 'Json', ...params }),
  });
  if (response?.responseCode !== 1000 || response.errors?.length ||
      (response.command !== undefined && response.command !== command)) {
    throw new ProviderError('Dinahosting command failed');
  }
  return response.data;
}

const dinahosting = defineProvider({
  id: 'dinahosting', name: 'Dinahosting', upstream: 'dinahosting',
  credentials: ['DINAHOSTING_USER', 'DINAHOSTING_PASSWORD'], batchSize: 1,
  notes: ['Requires approved API access. Availability can reflect activation in progress.'],
  async check([domain]) {
    const code = await dina('Domain_CheckForRegister', { domain });
    if (typeof code !== 'boolean') throw new ProviderError('Invalid Dinahosting availability');
    return [result(domain, code ? 'available' : 'unavailable', 'registrar',
      'Registrar status includes pending activations. Registry freshness unspecified.')];
  },
  async estimate(tld) {
    const price = async (action: 'create' | 'renew' | 'transfer') =>
      money(await dina('Billing_Price_Domain', { tld, period: '1', action, currency: 'EUR' }));
    const registrationCost = await price('create');
    if (registrationCost === undefined) throw new ProviderError('Invalid Dinahosting tariff');
    // Price commands take a TLD and a requested duration. Neither a specific
    // name nor the minimum duration is part of this tariff response.
    const renewalCost = await price('renew').catch(() => undefined);
    const transferCost = await price('transfer').catch(() => undefined);
    if (renewalCost === undefined || transferCost === undefined) reportPartial('Incomplete Dinahosting tariff.');
    return { currency: 'EUR', registrationCost, renewalCost, transferCost, note: 'One-year TLD tariff.' };
  },
});

export const providers: SearchProvider[] = [domainsbot, dinahosting];
