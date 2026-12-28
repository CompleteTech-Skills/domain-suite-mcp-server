import { randomUUID } from 'node:crypto';
import { TtlCache } from './cache.js';
import { config } from './config.js';
import { normalizeDomain, splitDomain } from './domain-utils.js';
import { chooseQuote, consensus, fresh, matchChecks, normalizeQuote, type Observation } from './evidence.js';
import { Budget, Limits, ProviderError } from './http.js';
import { capabilities, type SearchProvider } from './providers/base.js';
import { providers } from './registry.js';
import type {
  Capability, DomainComparison, Listing, PriceQuote, ProviderIssue, ProviderStatus,
  PurchasePlan, RegistrationResult,
} from './types.js';

const purchaseAllowlist = new Set(['cloudflare', 'porkbun']);

function status(provider: SearchProvider): ProviderStatus {
  const missing = provider.credentials.filter(key => !process.env[key]?.trim());
  const enabled = config.enabled.includes(provider.id);
  const metered = !!(provider.metered || provider.suggestMetered);
  const supported = capabilities(provider);
  const meteredOperations: Capability[] = provider.metered ? supported : provider.suggestMetered ? ['suggest'] : [];
  const needsOptIn = !config.metered.includes(provider.id);
  const missingByOperation: ProviderStatus['missingByOperation'] = {};
  for (const op of supported) {
    const optional = op === 'estimate' && provider.publicEstimate || op === 'suggest' && provider.publicSuggest;
    const extra = op === 'suggest' ? (provider.suggestCredentials ?? []).filter(key => !process.env[key]?.trim()) : [];
    const required = [...new Set([...(optional ? [] : missing), ...extra])];
    if (required.length) missingByOperation[op] = required;
  }
  return {
    id: provider.id, name: provider.name, upstream: provider.upstream, capabilities: supported,
    enabled, configured: !missing.length, missing, missingByOperation, metered, meteredOperations,
    explicitOnly: !!provider.explicitOnly, batchSize: provider.batchSize, rateLimits: provider.rateLimits,
    supportsEstimatedPricing: supported.includes('estimate'),
    supportsExactLookup: supported.includes('check'),
    supportsLivePurchase: purchaseAllowlist.has(provider.id) && !!provider.register,
    usable: supported.filter(op => enabled && !missingByOperation[op] &&
      (!needsOptIn || !meteredOperations.includes(op)) && (op !== 'suggest' || config.shareBrief)),
    notes: [
      ...provider.notes ?? [],
      ...provider.explicitOnly ? ['Checks require explicitly supplied names.'] : [],
      ...metered && !config.metered.includes(provider.id) ? ['Metered access disabled.'] : [],
    ],
  };
}

export function issue(id: string, operation: Capability, error: unknown): ProviderIssue {
  if (error instanceof ProviderError) {
    const { message: reason, httpStatus, retryAfter, retryable } = error;
    return { provider: id, operation, reason, httpStatus, retryAfter, retryable };
  }
  // An exception from a parser or SDK can contain personal data, requests, tokens
  // or private suggestions. Only locally defined error reasons cross this boundary.
  return { provider: id, operation, reason: 'Provider failed or returned invalid data' };
}

function purchasable(provider: SearchProvider, q: PriceQuote) {
  return purchaseAllowlist.has(provider.id) && provider.register && provider.canRegister?.(q) &&
    q.available && q.exact && q.registrar === provider.id && fresh(q.checkedAt) &&
    q.currency === 'USD' && q.unit === 'major' && q.totalInitialCost && Number(q.totalInitialCost.toFixed(2)) === q.totalInitialCost &&
    q.minimumRegistrationYears && q.premium === false;
}

function failure(domain: string, provider: SearchProvider, note: string): Observation {
  return { domain, signal: {
    source: provider.id, upstream: provider.upstream, status: 'failed', evidence: 'registrar',
    checkedAt: new Date().toISOString(), available: null, note,
  } };
}

export interface SearchSession {
  selected: SearchProvider[];
  budget: Budget;
  issues: ProviderIssue[];
  used: Set<string>;
  explicit: boolean;
}

function permit(session: SearchSession, provider: SearchProvider, operation: Capability) {
  const info = status(provider);
  if (!info.capabilities.includes(operation)) return false;
  if (info.meteredOperations.includes(operation) && !session.explicit) {
    session.issues.push({ provider: provider.id, operation, reason: 'Select metered providers explicitly' });
    return false;
  }
  if (info.usable.includes(operation)) return true;
  const reason = !info.enabled ? 'Disabled' :
    info.missingByOperation[operation] ? (operation === 'suggest' && (info.configured || provider.publicSuggest)
      ? 'Missing suggestion credentials' : 'Missing credentials') :
    operation === 'suggest' && !config.shareBrief ? 'Brief sharing disabled' : 'Metered access disabled';
  session.issues.push({ provider: provider.id, operation, reason });
  return false;
}

function chunks<T>(items: T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

class Pool {
  private readonly waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async run<T>(deadline: number, job: () => Promise<T>) {
    if (this.free) this.free--;
    else await new Promise<void>((resolve, reject) => {
      const ready = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(ready), 1);
        reject(new ProviderError('Tool deadline exceeded'));
      }, Math.max(1, deadline - Date.now()));
      this.waiting.push(ready);
    });
    try { return await job(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

type Offer = Listing & { provider: string; checkedAt: string };
interface Snapshot { domain: string; mode: string; quote: PriceQuote; }

export class ProviderManager {
  private readonly limits = new Limits();
  private readonly pool = new Pool(8);
  private readonly perProvider = new Map<string, Pool>();
  private readonly estimates = new Map<string, TtlCache<PriceQuote[] | null>>();
  private readonly checks = new Map<string, TtlCache<Observation[]>>();
  private readonly approvals = new TtlCache<Snapshot>(60_000, 256);

  constructor(private readonly registry: ReadonlyMap<string, SearchProvider> = providers) {}

  getProviderStatuses(): ProviderStatus[] {
    return Array.from(this.registry.values(), status);
  }

  session(ids?: string[]): SearchSession {
    const selected: SearchProvider[] = [];
    const issues: ProviderIssue[] = [];
    for (const id of new Set(ids ?? config.enabled)) {
      const provider = this.registry.get(id);
      if (!provider) throw new Error('Unknown provider ID. See list_domain_providers.');
      selected.push(provider);
    }
    return { selected, budget: new Budget(this.limits), issues, used: new Set(), explicit: ids !== undefined };
  }

  coverage(session: SearchSession) {
    const selected = session.selected.map(p => p.id);
    const issues = Array.from(new Map(session.issues.map(i => [JSON.stringify(i), i])).values());
    return {
      providerStatuses: session.selected.map(status),
      coverage: { selected, used: [...session.used], partial: !!issues.length, issues },
    };
  }

  private run<T>(session: SearchSession, p: SearchProvider, op: Capability, job: () => Promise<T>, names = 0) {
    let local = this.perProvider.get(p.id);
    if (!local) this.perProvider.set(p.id, local = new Pool(Math.min(2, p.concurrency ?? 2)));
    const { deadline } = session.budget;
    const billing = op === 'suggest' && p.suggestMetered ? { ...p, metered: true } : p;
    return local.run(deadline, () => this.pool.run(deadline, () => session.budget.run(billing, job, names, reason => {
      session.issues.push({ provider: p.id, operation: op, reason });
    })));
  }

  async suggest(session: SearchSession, query: string, tlds: string[], limit: number) {
    const names = new Map<string, string[]>();
    const groups = await Promise.all(session.selected.map(async p => {
      if (!p.suggest || !permit(session, p, 'suggest')) return [];
      session.used.add(p.id);
      try {
        const values = await this.run(session, p, 'suggest', () => p.suggest!(query, tlds, limit), p.suggestCost ? limit : 0);
        const selected = new Set<string>();
        for (const raw of values.slice(0, 500)) {
          try {
            const domain = normalizeDomain(raw);
            if (tlds.includes(splitDomain(domain).tld)) selected.add(domain);
          } catch { /* never forward malformed names for verification */ }
          if (selected.size >= limit) break;
        }
        return [...selected];
      } catch (error) {
        session.issues.push(issue(p.id, 'suggest', error));
        return [];
      }
    }));
    // Interleave sources so one large response cannot consume every candidate slot.
    for (let i = 0; i < limit; i++) groups.forEach((group, index) => {
      if (i >= group.length) return;
      const domain = group[i];
      const sources = names.get(domain) ?? [];
      sources.push(session.selected[index].id);
      names.set(domain, sources);
    });
    return names;
  }

  async resale(session: SearchSession, query: string, tlds: string[], limit: number) {
    const groups = await Promise.all(session.selected.map(async p => {
      const offers: Offer[] = [];
      if (!p.resale || !permit(session, p, 'resale')) return offers;
      if (!config.shareBrief) {
        try { normalizeDomain(query); } catch {
          session.issues.push({ provider: p.id, operation: 'resale', reason: 'Keyword sharing disabled' });
          return offers;
        }
      }
      session.used.add(p.id);
      try {
        const rows = await this.run(session, p, 'resale', () => p.resale!(query, tlds, limit), 1);
        for (const row of rows.slice(0, 500)) {
          if (offers.length >= limit) break;
          let domain;
          try { domain = normalizeDomain(row.domain); } catch { continue; }
          if (tlds.length && !tlds.includes(splitDomain(domain).tld)) continue;
          offers.push({ ...row, domain, provider: p.id, upstream: row.upstream ?? p.upstream,
            checkedAt: new Date().toISOString() });
        }
      } catch (error) { session.issues.push(issue(p.id, 'resale', error)); }
      return offers;
    }));
    const listings: Offer[] = [];
    for (let i = 0; i < limit; i++) {
      for (const group of groups) {
        if (group[i]) listings.push(group[i]);
        if (listings.length === limit) return listings;
      }
    }
    return listings;
  }

  private async check(session: SearchSession, p: SearchProvider, domains: string[], bypass: boolean) {
    session.used.add(p.id);
    const load = () => this.run(session, p, 'check', async () => {
      const rows = await p.check!(domains);
      return matchChecks(p, domains, rows, new Date().toISOString());
    }, domains.length);
    let cache = this.checks.get(p.id);
    if (!cache) this.checks.set(p.id, cache = new TtlCache(Math.min(60_000, p.cacheMs ?? 0)));
    try {
      const key = [...domains].sort().join(',');
      const results = bypass ? await load() : await cache.getOrLoad(key, load);
      if (results.some(row => row.signal.status === 'failed')) {
        cache.delete(key);
        session.issues.push({ provider: p.id, operation: 'check', reason: 'Partial or invalid check results' });
      }
      return results;
    } catch (error) {
      const detail = issue(p.id, 'check', error);
      session.issues.push(detail);
      return domains.map(domain => failure(domain, p, detail.reason));
    }
  }

  private async estimate(session: SearchSession, p: SearchProvider, tld: string) {
    session.used.add(p.id);
    let cache = this.estimates.get(p.id);
    if (!cache) this.estimates.set(p.id, cache = new TtlCache(p.estimateCacheMs ?? 0));
    try {
      return await cache.getOrLoad(tld, () => this.run(session, p, 'estimate', async () => {
        const price = await p.estimate!(tld);
        return price ? [price].flat().map(item => normalizeQuote(p, item, new Date().toISOString(), false)) : null;
      }));
    } catch (error) {
      session.issues.push(issue(p.id, 'estimate', error));
      return null;
    }
  }

  async compareDomains(inputs: string[], session = this.session(), mode: 'explicit' | 'generated' | 'purchase' = 'explicit') {
    const domains = [...new Set(inputs.map(normalizeDomain))];
    const observations = await Promise.all(session.selected.map(async p => {
      const records = new Map<string, Observation>();
      const prices = new Map<string, PriceQuote[]>();
      const outOfScope = p.explicitOnly && (mode === 'generated' ||
        (domains.length > 1 && p.bulk === false && p.batchSize === 1));
      if (p.check && permit(session, p, 'check')) {
        if (outOfScope) {
          session.issues.push({ provider: p.id, operation: 'check', reason: 'Requires an explicit name' });
        } else {
          const batches = chunks(domains, p.batchSize);
          const rows = await Promise.all(batches.map(batch => this.check(session, p, batch, mode === 'purchase')));
          for (const row of rows.flat()) records.set(row.domain, row);
        }
      }
      const denied = session.issues.some(i => i.provider === p.id && (i.httpStatus === 401 || i.httpStatus === 403));
      if ((!outOfScope || p.independentCatalog) && (!denied || p.publicEstimate) &&
          mode !== 'purchase' && p.estimate && permit(session, p, 'estimate')) {
        const tlds = new Set(domains.filter(name => {
          const observation = records.get(name);
          return observation?.signal.status !== 'premium' && !observation?.quote;
        })
          .map(name => splitDomain(name).tld));
        await Promise.all([...tlds].map(async tld => {
          const quote = await this.estimate(session, p, tld);
          if (quote) prices.set(tld, quote);
        }));
      }
      return { records, prices };
    }));
    return domains.map((domain): DomainComparison => {
      const { sld, tld } = splitDomain(domain);
      const availabilitySignals = observations.flatMap(({ records }) => records.get(domain)?.signal ?? []);
      if (['example.com', 'example.org', 'example.net'].includes(domain)) {
        availabilitySignals.push({
          source: 'policy', upstream: 'IANA', status: 'reserved', evidence: 'registry',
          checkedAt: new Date().toISOString(), available: false, note: 'RFC 6761 example domain',
        });
      }
      const result = consensus(availabilitySignals);
      const quotes = observations.flatMap(({ records, prices }) => {
        const quote = records.get(domain)?.quote;
        return [quote, ...(!quote && records.get(domain)?.signal.status !== 'premium' ? prices.get(tld) ?? [] : [])]
          .filter((q): q is PriceQuote => q !== undefined);
      });
      if (result.status === 'premium' && quotes.some(q => q.exact && q.available && q.premium === false)) {
        result.conflict = true;
        result.consensusAvailable = null;
        result.status = 'unknown';
      }
      const eligible = result.consensusAvailable && result.status !== 'premium' ? quotes.filter(q => purchasable(this.registry.get(q.registrar)!, q)) : [];
      const issues = session.issues.filter(i => i.operation !== 'check' ||
        !availabilitySignals.some(s => s.source === i.provider && s.status !== 'failed'));
      return { domain, sld, tld, ...result, availabilitySignals, quotes, issues,
        cheapestQuote: result.consensusAvailable ? chooseQuote(quotes) : null,
        livePurchasableVia: eligible.map(q => q.registrar) };
    });
  }

  async compareDomain(domain: string, session = this.session()) {
    return (await this.compareDomains([domain], session))[0];
  }

  createPurchasePlan(comparison: DomainComparison): PurchasePlan {
    const { domain, cheapestQuote } = comparison;
    const purchaseMode = config.purchaseMode;
    const purchaseQuote = comparison.consensusAvailable ? chooseQuote(comparison.quotes.filter(q =>
      comparison.livePurchasableVia.includes(q.registrar) && purchasable(this.registry.get(q.registrar)!, q))) : null;
    const recommendedRegistrar = purchaseQuote?.registrar ?? null;
    let guardPhrase: string | null = null;
    let expiresAt: string | undefined;
    const warnings: string[] = [];
    if (!purchaseQuote) warnings.push('No fresh, confirmed quote from an eligible purchase registrar.');
    else if (purchaseMode !== 'disabled') {
      guardPhrase = guard(domain, purchaseQuote) + ' ' + randomUUID();
      expiresAt = new Date(Date.parse(purchaseQuote.checkedAt) + 60_000).toISOString();
      this.approvals.set(guardPhrase, { domain, mode: purchaseMode, quote: { ...purchaseQuote } });
    }
    if (purchaseMode !== 'live') warnings.push('No order will be sent in ' + purchaseMode + ' mode.');
    if (recommendedRegistrar === 'cloudflare') warnings.push('Cloudflare does not lock the price between the final check and submission.');
    return { domain, recommendedRegistrar, canPurchaseNow: !!guardPhrase && purchaseMode === 'live',
      purchaseMode, cheapestQuote, purchaseQuote, guardPhrase, expiresAt, warnings,
      nextSteps: ['Confirm the registrar, currency, initial term and total with the user before registration.'] };
  }

  async registerDomain(input: string, registrar: string, phrase: string): Promise<RegistrationResult> {
    const domain = normalizeDomain(input);
    const mode = config.purchaseMode;
    const provider = this.registry.get(registrar);
    const approved = this.approvals.get(phrase);
    if (mode === 'disabled' || !approved || approved.mode !== mode || approved.domain !== domain || approved.quote.registrar !== registrar ||
        !provider?.register || !purchaseAllowlist.has(registrar) || !fresh(approved.quote.checkedAt)) {
      throw new Error('Missing, mismatched or expired purchase approval.');
    }
    this.approvals.delete(phrase); // consume before any asynchronous work
    const session = this.session();
    const [comparison] = await this.compareDomains([domain], session, 'purchase');
    const quote = comparison.quotes.find(q => purchasable(provider, q));
    if (!quote || !comparison.consensusAvailable || !fresh(approved.quote.checkedAt) ||
        guard(domain, quote) !== guard(domain, approved.quote) || termsChanged(approved.quote, quote)) {
      throw new Error('Purchase quote changed or could not be confirmed. Plan again.');
    }
    if (mode === 'manual') return {
      registrar, mode, liveAttempted: false, success: true, requestSummary: { domain, registrar, mode },
      response: { note: 'Manual mode. No order submitted.' },
    };
    try {
      return await this.run(session, provider, 'check', async () => {
        if (!fresh(approved.quote.checkedAt) || !fresh(quote.checkedAt) || config.purchaseMode !== mode) {
          throw new ProviderError('Purchase approval expired before submission.');
        }
        return provider.register!(domain, quote, mode);
      });
    } catch {
      throw new Error('Registration outcome uncertain. Check with the registrar before retrying.');
    }
  }
}

function termsChanged(previous: PriceQuote, current: PriceQuote) {
  return (['registrationCost', 'renewalCost', 'renewalTermCost', 'mandatoryFees', 'feesIncluded',
    'unit', 'premium', 'promotion', 'reportedAmount'] as const).some(key => previous[key] !== current[key]);
}

function guard(domain: string, quote: PriceQuote) {
  return 'BUY ' + domain + ' VIA ' + quote.registrar.toUpperCase() + ' FOR ' +
    quote.totalInitialCost!.toFixed(2) + ' ' + quote.currency + ' TERM ' + quote.minimumRegistrationYears + 'Y';
}
