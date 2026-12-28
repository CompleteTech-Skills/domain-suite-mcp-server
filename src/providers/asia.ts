import type { SearchProvider } from './base.js';
import { alibaba, huawei, tencent, tencentIntl } from './asia/cloud.js';
import { domani } from './asia/domani.js';
import { computingId, dewabiz, dotly } from './asia/indonesia.js';
import { muumuu, nicenic, valueDomain, west, yoodomain } from './asia/registrars.js';
import { rarist } from './asia/rarist.js';
import { registerLy, truehost } from './asia/whmcs.js';

export const providers: SearchProvider[] = [
  alibaba, huawei, tencent, tencentIntl, domani, computingId, dewabiz, dotly, muumuu, nicenic, valueDomain, west, yoodomain,
  rarist, registerLy, truehost('truehost.cloud'), truehost('truehost.co.ke'),
];
