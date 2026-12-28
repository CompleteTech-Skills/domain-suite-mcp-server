import { z } from 'zod';
import { config } from './config.js';
import { expandDomains, generateBaseNames, normalizeDomain, normalizeTld } from './domain-utils.js';
import { ProviderManager } from './provider-manager.js';
import { assessDomain } from './scoring.js';
import type { DomainComparison } from './types.js';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
}

const manager = new ProviderManager();
const providers = z.array(z.string().min(1).max(80)).max(32).optional()
  .describe('Provider IDs to use. Only operator-enabled providers receive requests.');
const query = z.string().trim().min(3).max(512);
const domain = z.string().min(1).max(1024);
const tlds = z.array(z.string().min(1).max(255)).max(20).optional();
const limit = z.number().int().min(1).max(50).optional();

export const tools: ToolDefinition[] = [
  {
    name: 'list_domain_providers',
    description: 'List capabilities, configuration, missing environment variable names and enabled operations offline.',
    inputSchema: {},
  },
  {
    name: 'discover_domain_options',
    description: 'Generate candidates locally, optionally merge provider suggestions, then check and rank them.',
    inputSchema: {
      query, providers, tlds, maxBaseNames: z.number().int().min(1).max(30).optional(),
      maxResults: limit, includeUnavailable: z.boolean().optional(),
      shareBrief: z.boolean().optional().describe('Allow sending the query to suggestion providers when the operator has opted in.'),
    },
  },
  {
    name: 'compare_domain_prices',
    description: 'Compare new registrations, estimates and availability evidence for one domain.',
    inputSchema: { domain, providers },
  },
  {
    name: 'assess_domain_candidates',
    description: 'Rank an explicit shortlist using availability, price and fit. The query is scored locally.',
    inputSchema: { query, domains: z.array(domain).min(1).max(20), providers,
      budgetLimit: z.number().positive().finite().optional().describe('First-year budget in USD.') },
  },
  {
    name: 'search_domain_listings',
    description: 'Send a marketplace keyword or domain to enabled aftermarket services. Results are resale offers only.',
    inputSchema: { query: query.min(1), providers, tlds, limit },
  },
  {
    name: 'plan_domain_purchase',
    description: 'Prepare a single-use confirmation for an exact, supported registration quote.',
    inputSchema: { domain },
  },
  {
    name: 'register_domain',
    description: 'Billable in live mode. Requires explicit user approval of the exact registrar, domain, term and price.',
    inputSchema: { domain, registrar: z.enum(['porkbun', 'cloudflare']), guardPhrase: z.string().min(1).max(1024) },
  },
];

function ranked(comparison: DomainComparison, query: string, budget?: number) {
  const assessment = assessDomain(comparison, query, budget);
  const allowEstimate = !comparison.conflict && comparison.consensusAvailable !== false &&
    !comparison.quotes.some(q => q.exact || q.premium) && comparison.status !== 'premium';
  const firstYear = comparison.cheapestQuote ?? (allowEstimate ? comparison.quotes.find(q =>
    q.currency === 'USD' && q.unit === 'major' && q.registrationCost !== undefined) : undefined);
  return {
    ...comparison, ...assessment,
    estimatedRegistrationCost: firstYear?.registrationCost,
    estimatedCostSource: firstYear?.registrationCost !== undefined ? firstYear.registrar : undefined,
    estimatedCurrency: firstYear?.registrationCost !== undefined ? firstYear.currency : undefined,
  };
}

function extensions(requested: string[] | undefined, defaults: string[]) {
  const chosen = requested?.length ? requested : defaults;
  if (chosen.length > 20) throw new Error('Too many requested extensions.');
  return [...new Set(chosen.map(normalizeTld))];
}

export async function executeTool(
  toolName: string, args: Record<string, unknown>, service = manager
): Promise<unknown> {
  const tool = tools.find(item => item.name === toolName);
  if (!tool) throw new Error('Unknown tool.');
  const parsed = z.object(tool.inputSchema).strict().safeParse(args);
  if (!parsed.success) throw new Error('Invalid tool arguments.');
  const input = parsed.data;
  if (toolName === 'list_domain_providers') {
    return { providerStatuses: service.getProviderStatuses(), shareBrief: config.shareBrief };
  }
  if (toolName === 'register_domain') return service.registerDomain(input.domain, input.registrar, input.guardPhrase);
  const session = service.session(input.providers);
  const coverage = () => service.coverage(session);
  switch (toolName) {
    case 'discover_domain_options': {
      const query: string = input.query;
      const limit = input.maxResults ?? 20;
      const tlds = extensions(input.tlds, config.defaultTlds);
      const baseNames = generateBaseNames(query, input.maxBaseNames ?? 12);
      const local = expandDomains(baseNames, tlds).map(normalizeDomain);
      const candidates = new Set<string>();
      const suggestions = input.shareBrief === false ? new Map<string, string[]>()
        : await service.suggest(session, query, tlds, limit);
      const upstream = [...suggestions.keys()];
      // Keep both native and local suggestions represented even in a small shortlist.
      const cap = Math.min(limit * 2, 50);
      for (let i = 0; i < Math.max(local.length, upstream.length) && candidates.size < cap; i++) {
        if (upstream[i]) candidates.add(upstream[i]);
        if (local[i] && candidates.size < cap) candidates.add(local[i]);
      }
      const comparisons = await service.compareDomains([...candidates], session, 'generated');
      const results = comparisons.map(row => ({ ...ranked(row, query), suggestedBy: suggestions.get(row.domain) ?? [],
        suggestionCredits: session.selected.filter(p => p.suggestionCredit && suggestions.get(row.domain)?.includes(p.id))
          .map(p => ({ provider: p.id, url: p.suggestionCredit!(row.domain) })) }))
        .filter(item => input.includeUnavailable || item.availability !== false)
        .sort((a, b) => Number(b.availability ?? 0.5) - Number(a.availability ?? 0.5) || b.score - a.score)
        .slice(0, limit);
      return { query, baseNames, ...coverage(), results };
    }
    case 'compare_domain_prices': {
      const comparison = await service.compareDomain(input.domain, session);
      return { comparison, ...coverage() };
    }
    case 'assess_domain_candidates': {
      const { query, budgetLimit } = input;
      const comparisons = await service.compareDomains(input.domains, session);
      const ranking = comparisons.map(row => ranked(row, query, budgetLimit)).sort((a, b) => b.score - a.score);
      return { query, budgetLimit, ranking, ...coverage() };
    }
    case 'search_domain_listings': {
      const listings = await service.resale(session, input.query, extensions(input.tlds, []), input.limit ?? 20);
      return { listings, ...coverage() };
    }
    case 'plan_domain_purchase': {
      const [comparison] = await service.compareDomains([input.domain], session, 'purchase');
      return { comparison, plan: service.createPurchasePlan(comparison), ...coverage() };
    }
  }
}
