import type { SearchProvider } from './base.js';
import { atakDomain, domainNameApi } from './resellers/atak.js';
import { centralnic } from './resellers/centralnic.js';
import { logicBoxesProviders } from './resellers/logicboxes.js';
import { internetx } from './resellers/internetx.js';
import { netistrar } from './resellers/netistrar.js';
import { openprovider } from './resellers/openprovider.js';
import { enom, opensrs } from './resellers/tucows.js';

export const providers: SearchProvider[] = [
  domainNameApi, atakDomain, ...logicBoxesProviders, openprovider, centralnic, internetx, netistrar, enom, opensrs,
];
