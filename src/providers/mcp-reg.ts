// The registry also points to REST contracts and feeds. Where these expose
// the same operations with typed results, use them instead of a second wrapper.
import type { SearchProvider } from './base.js';
import { remote } from './mcp-reg/remote.js';
import { regional } from './mcp-reg/regional.js';
import { retail } from './mcp-reg/retail.js';

export const providers: SearchProvider[] = [...remote, ...regional, ...retail];
