import type { SearchProvider } from './base.js';
import { dnr } from './mcp/dnr.js';
import { aiPayGen, findADomain, indoDomains, regfish } from './mcp/followup.js';
import { hostworld, rocket, rocketMcp } from './mcp/germany.js';
import { nameAi } from './mcp/name-ai.js';
import { namepico } from './mcp/namepico.js';
import { godaddy, instantSearch } from './mcp/public.js';
import { dotbunker, piyodo, registroDigital } from './mcp/regional.js';
import { namecheap, spaceship } from './mcp/registrars.js';
import { rapidToolset, whoisInfoTr } from './mcp/whois.js';

export const providers: SearchProvider[] = [
  dnr, godaddy, instantSearch, namecheap, spaceship, nameAi,
  namepico, rocket, rocketMcp, hostworld, dotbunker, piyodo, registroDigital,
  rapidToolset, whoisInfoTr, regfish, findADomain, indoDomains, aiPayGen,
];
