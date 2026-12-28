import type { SearchProvider } from './base.js';
import { dnsForSale } from './legacy/dns-for-sale.js';
import { namegarage } from './legacy/namegarage.js';
import { rdap } from './rdap.js';
import { porkbun } from './porkbun.js';
import { namecheap } from './namecheap.js';
import { cloudflare } from './cloudflare.js';

export const providers: SearchProvider[] = [rdap, porkbun, namecheap, cloudflare, dnsForSale, namegarage];
