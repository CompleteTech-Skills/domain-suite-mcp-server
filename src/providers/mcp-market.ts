import type { SearchProvider } from './base.js';
import { atom } from './mcp-market/atom.js';
import { expiry } from './mcp-market/expiry.js';
import { publicMarkets } from './mcp-market/public.js';

export const providers: SearchProvider[] = [...atom, ...publicMarkets, ...expiry];
