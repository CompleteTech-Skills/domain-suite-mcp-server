import { randomUUID } from 'node:crypto';
import { normalizeDomain } from '../../domain-utils.js';
import { ProviderError, readText, request } from '../../http.js';
import { defineProvider, result } from '../base.js';
import { parseChecks } from '../epp.js';
import { DOMAIN, parseFrame } from '../epp/session.js';

const EPP = 'urn:ietf:params:xml:ns:epp-1.0';
const profile = { id: 'registro-it', name: 'Registro .it' };

function encode(value: string | undefined) {
  if (!value) throw new ProviderError('Missing Italian registry credentials');
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Registro .it binds EPP to HTTPS. A fresh login starts each lookup, and its
// cookie must never survive this three-command session or leave this origin.
async function command(xml: string, expected: string, cookie?: string) {
  const id = randomUUID();
  const response = await request('https://epp.nic.it/', {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', ...(cookie ? { Cookie: cookie } : {}) },
    body: `<?xml version="1.0" encoding="UTF-8"?><epp xmlns="${EPP}"><command>${xml}<clTRID>${id}</clTRID></command></epp>`,
  }, [], { retry: false });
  const body = await readText(response);
  try {
    if (body.length > 256 * 1024 || body.includes('\uFFFD')) throw new Error();
    const data = parseFrame(Buffer.from(body), EPP).one('response');
    if (data?.one('result')?.attr('code') !== expected || data.one('trID')?.one('clTRID')?.text !== id) {
      throw new Error();
    }
    return { data, headers: response.headers };
  } catch {
    throw new ProviderError('Invalid or rejected Registro .it EPP command');
  }
}

export const italyEpp = defineProvider({
  id: 'epp-registro-it', name: 'Registro .it EPP', upstream: profile.id, batchSize: 5,
  credentials: ['EPP_REGISTRO_IT_ID', 'EPP_REGISTRO_IT_PASSWORD'],
  explicitOnly: true, concurrency: 1, maxRequests: 9,
  // Conservatively count each name against the daily check-command ceiling.
  rateLimits: [{ units: 'domains', limit: 20_000, windowMs: 86_400_000 }],
  notes: ['Authorized registrars with approved IPs only. Standard production checks only.'],
  async check(domains) {
    const inputs = domains.map(normalizeDomain);
    const names = inputs.filter(name => name.endsWith('.it'));
    const other = inputs.filter(name => !name.endsWith('.it'))
      .map(name => result(name, 'unsupported', 'registry', 'Only .it is supported'));
    if (!names.length) return other;
    if (names.length > 5) throw new ProviderError('Registro .it batch limit exceeded');
    const login = '<login><clID>' + encode(process.env.EPP_REGISTRO_IT_ID) + '</clID>' +
      '<pw>' + encode(process.env.EPP_REGISTRO_IT_PASSWORD) + '</pw>' +
      '<options><version>1.0</version><lang>en</lang></options>' +
      `<svcs><objURI>urn:ietf:params:xml:ns:contact-1.0</objURI><objURI>${DOMAIN}</objURI>` +
      '<svcExtension><extURI>http://www.nic.it/ITNIC-EPP/extepp-2.0</extURI>' +
      '<extURI>http://www.nic.it/ITNIC-EPP/extcon-1.0</extURI>' +
      '<extURI>http://www.nic.it/ITNIC-EPP/extdom-2.0</extURI>' +
      '<extURI>urn:ietf:params:xml:ns:rgp-1.0</extURI></svcExtension></svcs></login>';
    const { headers } = await command(login, '1000');
    const sessions = headers.getSetCookie().filter(value => value.startsWith('JSESSIONID='));
    const cookie = sessions[0]?.split(';')[0];
    if (sessions.length !== 1 || !/^JSESSIONID=[A-Za-z0-9._-]{1,256}$/u.test(cookie)) {
      throw new ProviderError('Missing or ambiguous Registro .it session');
    }
    try {
      const list = names.map(name => '<domain:name>' + name + '</domain:name>').join('');
      const { data } = await command(`<check><domain:check xmlns:domain="${DOMAIN}">${list}</domain:check></check>`,
        '1000', cookie);
      return other.concat(parseChecks(data, profile, names));
    } finally {
      await command('<logout/>', '1500', cookie);
    }
  },
});
