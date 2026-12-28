import type { SearchProvider } from './base.js';
import { argcli, best, how, rdapapi, trips, intel, orbitfour, sentinel, three, tlders } from './mcp-data/public.js';
import { just, airaptr, hunt, details } from './mcp-data/remote.js';
import { cheapest, uidomains, unique, investor } from './mcp-data/catalogs.js';
import { mooninc, bonadeed, kicks, domainiom, domainium } from './mcp-data/discovery.js';

export const providers: SearchProvider[] = [
  rdapapi, how, trips, orbitfour, tlders, best, argcli, sentinel, three, intel, just, airaptr, hunt, details,
  cheapest, uidomains, unique, investor, mooninc, bonadeed, kicks, domainiom, domainium,
];
