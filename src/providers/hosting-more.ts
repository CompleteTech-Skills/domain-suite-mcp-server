import type { SearchProvider } from './base.js';
import { centralAsia } from './hosting-more/central-asia.js';
import { retailers } from './hosting-more/retailers.js';
import { storefronts } from './hosting-more/storefronts.js';

export const providers: SearchProvider[] = [...centralAsia, ...retailers, ...storefronts];
