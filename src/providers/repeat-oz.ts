import type { SearchProvider } from './base.js';
import { logicBoxes } from './resellers/logicboxes.js';
import { pointer } from './repeat-oz/pointer.js';
import { whoVn } from './repeat-oz/who-vn.js';

export const providers: SearchProvider[] = [
  logicBoxes('vebonix', 'Vebonix', 'VEBONIX'),
  pointer, whoVn,
];
