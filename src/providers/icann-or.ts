import type { SearchProvider } from './base.js';
import { registrarRdap } from './icann-or/registrar-rdap.js';
import { planet } from './icann-or/planet.js';
import { opus } from './icann-or/opus.js';
import { connect, onlinenic } from './icann-or/resellers.js';
import { r01, regtons } from './icann-or/soap.js';
import { logicBoxes } from './resellers/logicboxes.js';

export const providers: SearchProvider[] = [
  opus, connect, onlinenic, regtons, r01, planet, registrarRdap,
  { ...logicBoxes('regway', 'Regway', 'REGWAY'), requestsPerDomain: 1 },
];
