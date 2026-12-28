import type { PurchaseMode } from './types.js';

const list = (value?: string) =>
  [...new Set(value?.split(',').map(id => id.trim().toLowerCase()).filter(Boolean) ?? [])];

function parsePurchaseMode(value?: string): PurchaseMode {
  return value === 'manual' || value === 'live' ? value : 'disabled';
}

export const config = {
  get defaultTlds() {
    return list(process.env.DEFAULT_TLDS || 'com,ai,dev,io,app,co');
  },
  get enabled() {
    // Setting an explicit list also lets operators disable the built-ins.
    return list(process.env.DOMAIN_PROVIDERS ?? 'rdap,porkbun,namecheap,cloudflare');
  },
  get metered() { return list(process.env.DOMAIN_METERED_PROVIDERS); },
  get shareBrief() { return process.env.DOMAIN_SHARE_BRIEF === 'true'; },
  get purchaseMode() { return parsePurchaseMode(process.env.DOMAIN_PURCHASE_MODE); },
  get userAgent() { return process.env.DOMAIN_USER_AGENT?.trim() || 'complete-tech-domain-suite/0.1.0'; },
};
