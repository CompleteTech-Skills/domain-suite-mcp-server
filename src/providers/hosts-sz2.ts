import type { SearchProvider } from './base.js';
import { logicBoxes } from './resellers/logicboxes.js';

export const providers: SearchProvider[] = [
  { ...logicBoxes('resellbiz', 'Resell.biz', 'RESELLBIZ'), requestsPerDomain: 1 },
  // This reseller publishes httpapi.com for both exact and premium checks.
  { ...logicBoxes('startreseller', 'Startreseller', 'STARTRESELLER', 'httpapi.com'),
    requestsPerDomain: 1, concurrency: 1, minIntervalMs: 250 },
];
