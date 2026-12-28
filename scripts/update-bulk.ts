import { writeFileSync } from 'node:fs';
import { bulkProviders } from '../src/registry.js';

writeFileSync(new URL('../docs/bulk-providers.json', import.meta.url), JSON.stringify(bulkProviders(), null, 2) + '\n');
