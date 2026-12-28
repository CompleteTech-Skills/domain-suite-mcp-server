import type { SearchProvider } from './base.js';
import { domainbox } from './locales/domainbox.js';
import { dondominio, inwx, loopia, netim, transip } from './locales/europe.js';
import { joker, jokerDas } from './locales/joker.js';
import { bestname, internetbs, regery, yoncuProvider } from './locales/regional.js';
import { domainsZA, hostingDe, neubox } from './locales/resellers.js';

export const providers: SearchProvider[] = [
  bestname, domainbox, domainsZA, dondominio, hostingDe, inwx, internetbs, joker, jokerDas,
  loopia, netim, neubox, regery, transip, yoncuProvider,
];
