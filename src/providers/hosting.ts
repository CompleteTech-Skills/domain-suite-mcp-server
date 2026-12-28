import type { SearchProvider } from './base.js';
import { cpanel, hostinger, squarespace, whmcs, wix, wordpress } from './hosting/platforms.js';
import { infomaniak, ovh, scaleway, scalewayPublic } from './hosting/europe.js';
import { entri, ionos } from './hosting/mcp.js';

export const providers: SearchProvider[] = [
  cpanel, hostinger, squarespace, whmcs, wix, wordpress, infomaniak, ovh, scaleway, scalewayPublic, entri, ionos,
];
