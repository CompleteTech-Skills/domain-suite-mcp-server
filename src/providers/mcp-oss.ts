import type { SearchProvider } from './base.js';
import { canyougrab, dotslug, vee3 } from './mcp-oss/credits.js';
import { nymrel, shortfree } from './mcp-oss/sources.js';
import { pipeworx, namingworks } from './mcp-oss/ideas.js';
import { digmyname } from './mcp-oss/digmyname.js';
import { domainFinder, remotify, roc, searchKing, tldmint } from './mcp-oss/public.js';

export const providers: SearchProvider[] = [
  digmyname, domainFinder, remotify, roc('domainroc', 'DomainROC'), roc('namepopo', 'Namepopo'),
  searchKing, tldmint, canyougrab, dotslug, vee3, nymrel, shortfree, pipeworx, namingworks,
];
