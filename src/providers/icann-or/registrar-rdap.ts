import { splitDomain } from '../../domain-utils.js';
import { defineProvider, result } from '../base.js';
import { lookupRdap } from '../rdap.js';

interface Profile {
  url: string;
  tlds?: string[];
  prefix?: '' | 'domain/';
  needsContact?: boolean;
}

// Pinned registrar RDAP profiles from IANA and first-party instructions.
// The operator must select a single registrar. Never broadcast names across
// the directory. Only apply a suffix filter for known coverage restrictions.
const profiles = new Map<string, Profile>([
  // Profiles served by Tucows. Keep the sponsor ID and service subdomain paired.
  ['13', { url: 'https://webcentralgroup.rdap.tucows.com/' }],
  ['48', { url: 'https://enom.rdap.tucows.com/' }],
  ['65', { url: 'https://domainpeople.rdap.tucows.com/' }],
  ['69', { url: 'https://opensrs.rdap.tucows.com/' }],
  ['79', { url: 'https://easyspace.rdap.tucows.com/' }],
  ['431', { url: 'https://dreamhost.rdap.tucows.com/' }],
  ['469', { url: 'https://easydns.rdap.tucows.com/' }],
  ['604', { url: 'https://iregister.rdap.tucows.com/' }],
  ['1375', { url: 'https://registerca.rdap.tucows.com/' }],
  ['1424', { url: 'https://interplanet.rdap.tucows.com/' }],
  ['1591', { url: 'https://promopeople.rdap.tucows.com/' }],
  ['1727', { url: 'https://papaki.rdap.tucows.com/' }],
  ['1750', { url: 'https://authenticweb.rdap.tucows.com/' }],
  // Individual registrar profiles.
  ['78', { url: 'https://rdap.psi.jp/', tlds: ['com', 'net'] }],
  ['99', { url: 'https://www.pairdomains.com/rdap/' }],
  ['128', { url: 'https://rdap.domainregistry.com/' }],
  ['226', { url: 'https://rdap.telekom-registrar.de/rdap/', tlds: ['com', 'net', 'org', 'info', 'biz', 'mobi'] }],
  // IANA provides the complete /domain/ path. Append only the exact name.
  ['896', { url: 'https://whois-rdap.aruba.it/rdap/domain/', prefix: '' }],
  ['3785', { url: 'https://rdap.domain.cam/', tlds: ['cam'] }],
  ['3866', { url: 'https://rdap.active.domains/', tlds: ['ru', 'su', 'xn--p1ai'] }],
  ['3870', { url: 'https://rdap.dotwee.com/' }],
  ['3951', { url: 'https://wedominios.webempresa.eu/rdap/' }],
  ['4159', { url: 'https://rdap.vezra.com/v1/' }],
  ['4314', { url: 'https://rdap.namefort.com/' }],
  ['4315', { url: 'https://rdap.nametrust.com/', needsContact: true }],
  ['4551', { url: 'https://rdap.greenmark.it/', tlds: ['com', 'net', 'org', 'store', 'online', 'cloud'] }],
  // BestCert publishes this exact nonstandard lookup path in its operator
  // guide. Do not also try the alternate IANA base or follow redirects.
  ['4563', { url: 'https://rdap.bestcerts.com/rdap/', prefix: '' }],
]);

export const registrarRdap = defineProvider({
  id: 'registrar-rdap', name: 'Registrar RDAP', upstream: 'iana-registrar-ids',
  credentials: ['REGISTRAR_RDAP_IANA_ID'], optional: ['REGISTRAR_RDAP_CONTACT'],
  explicitOnly: true, batchSize: 1, bulk: false,
  concurrency: 1, maxRequests: 1, rateLimits: [{ units: 'requests', limit: 1, windowMs: 60_000 }],
  notes: [
    'Choose one IANA ID (' + [...profiles.keys()].join(', ') + '). Single user-requested registration research only.',
    'Use only for permitted registration verification. No automated commercial data extraction, collection or redistribution.',
    'IANA 4315 requires REGISTRAR_RDAP_CONTACT, an operator contact email shared only with Nametrust.',
    'Tucows profiles require a legitimate purpose. Delete data as soon as that purpose ends. Never compile, repackage or disseminate it.',
    'A registrar sees its own registrations. Missing records never establish availability. No bulk queries or marketing.',
  ],
  async check([domain]) {
    const profile = profiles.get(process.env.REGISTRAR_RDAP_IANA_ID!);
    if (!profile) return [result(domain, 'unsupported', 'rdap', 'Unsupported IANA registrar ID')];
    if (profile.tlds && !profile.tlds.includes(splitDomain(domain).tld)) {
      return [result(domain, 'unsupported', 'rdap', 'Outside this registrar RDAP profile')];
    }
    let userAgent: string | undefined;
    if (profile.needsContact) {
      const contact = process.env.REGISTRAR_RDAP_CONTACT ?? '';
      if (contact.length > 254 || !/^[a-z0-9._+-]{1,64}@(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i.test(contact)) {
        return [result(domain, 'failed', 'rdap', 'A valid REGISTRAR_RDAP_CONTACT is required for this profile')];
      }
      userAgent = 'complete-tech-domain-suite/0.1.0 (mailto:' + contact + ')';
    }
    const records = await lookupRdap(domain, new URL(profile.url), { prefix: profile.prefix, userAgent });
    return records.map(row => row.status === 'registered'
      ? { ...row, note: 'Matching registration object at the selected registrar.' }
      : row);
  },
});
