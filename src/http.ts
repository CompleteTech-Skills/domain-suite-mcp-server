import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import type { SearchProvider } from './providers/base.js';

export class ProviderError extends Error {
  constructor(reason: string, readonly httpStatus?: number, readonly retryAfter?: number,
              readonly retryable = false) {
    super(reason);
  }
}

interface Window {
  events: { time: number; count: number; units: string }[];
  blockedUntil: number;
  nextRequest: number;
}
interface Scope {
  provider: SearchProvider;
  budget: Budget;
  window: Window;
  session?: { left: number };
  partial?: (reason: string) => void;
}
const current = new AsyncLocalStorage<Scope>();

// One instance per server, shared across tools and clients so a second request
// does not clear a provider's cooldown. No names or credentials stored here.
export class Limits {
  private readonly windows = new Map<string, Window>();
  window(provider: SearchProvider): Window {
    let window = this.windows.get(provider.id);
    if (!window) {
      window = { events: [], blockedUntil: 0, nextRequest: 0 };
      this.windows.set(provider.id, window);
    }
    return window;
  }
}

export class Budget {
  private remaining = 100;
  private meteredRemaining = 100;
  private readonly meteredUnits = new Map<string, number>();
  private readonly calls = new Map<string, number>();
  readonly deadline: number;
  constructor(readonly limits: Limits, readonly retry = true, durationMs = 16_000) {
    this.deadline = Date.now() + durationMs;
  }

  spend(provider: SearchProvider, cost = 1, session = false): void {
    const count = this.calls.get(provider.id) ?? 0;
    if (cost > this.remaining || count + cost > (provider.maxRequests ?? (session ? 24 : 12))) {
      throw new ProviderError('Request budget exhausted');
    }
    this.remaining -= cost;
    this.calls.set(provider.id, count + cost);
  }

  async run<T>(provider: SearchProvider, fn: () => Promise<T>, names = 1, partial?: (reason: string) => void): Promise<T> {
    const window = this.limits.window(provider);
    const time = this.deadline - Date.now();
    if (time <= 0) throw new ProviderError('Tool deadline exceeded');
    checkCooldown(window);
    quota(provider, window, 'domains', names);
    if (provider.metered) {
      // Cap both calls and names even for a single native bulk request.
      const cost = Math.max(1, names);
      const charged = this.meteredUnits.get(provider.id) ?? 0;
      if (cost > this.meteredRemaining || charged + cost > 50) throw new ProviderError('Metered budget exceeded');
      this.meteredRemaining -= cost;
      this.meteredUnits.set(provider.id, charged + cost);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        current.run({ provider, budget: this, window, partial }, fn),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('Tool deadline exceeded')), time);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

function checkCooldown(window: Window) {
  const remaining = window.blockedUntil - Date.now();
  if (remaining > 0) throw new ProviderError('Provider cooling down', 429, Math.ceil(remaining / 1000), true);
}

// Reserve the full MCP exchange before opening a session. A busy tool cannot
// take away another session's final DELETE. Return unused capacity on close.
export async function reserveSession<T>(requests: number, run: () => Promise<T>): Promise<T> {
  const scope = current.getStore();
  if (!scope) return run();
  const { budget, provider, window } = scope;
  checkCooldown(window);
  if (Date.now() >= budget.deadline) throw new ProviderError('Tool deadline exceeded');
  const session = { left: requests };
  budget.spend(provider, requests, true);
  let event: { count: number } | undefined;
  try {
    event = quota(provider, window, 'requests', requests);
    return await current.run({ ...scope, session }, run);
  } finally {
    if (event) event.count -= session.left;
    budget.spend(provider, -session.left, true);
    session.left = 0;
  }
}

export function spendRequest(cleanup = false): void {
  const scope = current.getStore();
  if (!scope) return; // isolated adapter tests
  if (!cleanup) {
    if (scope.budget.deadline <= Date.now()) throw new ProviderError('Tool deadline exceeded');
    checkCooldown(scope.window);
  }
  if (scope.session) {
    if (scope.session.left <= (cleanup ? 0 : 1)) throw new ProviderError('Session request limit reached');
    scope.session.left--;
    return;
  }
  quota(scope.provider, scope.window, "requests", 1);
  scope.budget.spend(scope.provider);
}

function retryDelay(header: string | null): number | undefined {
  if (!header?.trim()) return undefined;
  if (/^\d+$/.test(header)) return Number(header);
  const ms = Date.parse(header) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0, Math.ceil(ms / 1000));
}

const transient = new Set([408, 429, 500, 502, 503, 504]);

export async function request(
  target: string | URL | Request, init: RequestInit = {}, allowedStatuses: number[] = [],
  options: { retry?: boolean; cleanup?: boolean } = {},
): Promise<Response> {
  const scope = current.getStore();
  const cleanup = !!scope?.session && (init.method === "DELETE" || !!options.cleanup);
  const deadline = cleanup ? Date.now() + 1000 : scope?.budget.deadline ?? Date.now() + 16_000;
  const retry = options.retry !== false && !scope?.provider.metered &&
    scope?.budget.retry !== false && !scope?.provider.rateLimits?.length;
  for (let attempt = 0; ; attempt++) {
    if (!cleanup && scope?.provider.minIntervalMs) {
      const next = Math.max(scope.window.nextRequest, Date.now());
      if (next >= deadline) throw new ProviderError('Provider pacing exceeds deadline');
      scope.window.nextRequest = next + scope.provider.minIntervalMs;
      if (next > Date.now()) await sleep(next - Date.now());
    }
    spendRequest(cleanup);
    const headers = new Headers(init.headers ?? (target instanceof Request ? target.headers : undefined));
    if (!headers.has('user-agent')) headers.set('user-agent', config.userAgent);
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(8000, deadline - Date.now())));
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    let failure: ProviderError;
    try {
      const response = await fetch(target, { ...init, headers, redirect: 'error', signal });
      if (response.ok || allowedStatuses.includes(response.status)) return response;
      void response.body?.cancel().catch(() => {});
      const status = response.status;
      const delay = retryDelay(response.headers.get('retry-after')) ?? (status === 429 ? 60 : undefined);
      if (delay && scope) {
        scope.window.blockedUntil = Math.max(scope.window.blockedUntil, Date.now() + delay * 1000);
      }
      failure = new ProviderError('Provider returned HTTP ' + status, status, delay, transient.has(status));
    } catch {
      // Transport errors commonly include a URL, a query or a credential.
      failure = new ProviderError(signal.aborted ? 'Provider timed out' : 'Transport failure', undefined, undefined, true);
    }
    const pause = Math.max(100, (failure.retryAfter ?? 0) * 1000);
    if (!retry || !failure.retryable || attempt || pause > 1000 ||
        Date.now() + pause >= deadline || init.signal?.aborted) throw failure;
    await sleep(pause);
  }
}

export async function text(url: string | URL | Request, init?: RequestInit, encoding = "utf-8"): Promise<string> {
  const response = await request(url, init);
  return readText(response, encoding);
}

export async function readText(response: Response, encoding = "utf-8"): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder(encoding);
  let length = 0;
  let value = '';
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) return value + decoder.decode();
    length += chunk.value.length;
    if (length > 8 * 1024 * 1024) {
      await reader.cancel();
      throw new ProviderError('Response too large');
    }
    value += decoder.decode(chunk.value, { stream: true });
  }
}

export async function json(url: string | URL | Request, init?: RequestInit): Promise<any> {
  const content = await text(url, init);
  try { return JSON.parse(content); } catch { throw new ProviderError("Invalid JSON response"); }
}

function quota(provider: SearchProvider, window: Window, units: 'domains' | 'requests', count: number) {
  const limits = provider.rateLimits ?? [];
  if (!limits.some(limit => limit.units === units)) return;
  const now = Date.now();
  const since = now - Math.max(...limits.map(rule => rule.windowMs));
  window.events = window.events.filter(e => e.time > since);
  for (const rule of limits) {
    if (rule.units !== units) continue;
    const used = window.events.filter(e => e.units === units && e.time > now - rule.windowMs)
      .reduce((sum, e) => sum + e.count, 0);
    if (used + count > rule.limit) throw new ProviderError('Local quota reached');
  }
  const event = { time: now, count, units };
  window.events.push(event);
  return event;
}

export function reportPartial(reason: string): void {
  current.getStore()?.partial?.(reason);
}
