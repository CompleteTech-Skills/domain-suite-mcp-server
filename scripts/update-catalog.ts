import { writeFileSync } from 'node:fs';
import { generated } from './catalog.js';

for (const [path, body] of generated()) writeFileSync(path, body);
