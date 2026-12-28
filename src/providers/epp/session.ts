import { randomUUID } from 'node:crypto';
import tls from 'node:tls';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { ProviderError, spendRequest } from '../../http.js';

const EPP = 'urn:ietf:params:xml:ns:epp-1.0';
export const DOMAIN = 'urn:ietf:params:xml:ns:domain-1.0';
export const CZ_DOMAIN = 'http://www.nic.cz/xml/epp/domain-1.4';
export const EE_DOMAIN = 'https://epp.tld.ee/schema/domain-eis-1.0.xsd';
const EE_EPP = 'https://epp.tld.ee/schema/epp-ee-1.0.xsd';
export const FEE = 'urn:ietf:params:xml:ns:epp:fee-1.0';
export const FEE_05 = 'urn:ietf:params:xml:ns:fee-0.5';
export const FEE_09 = 'urn:ietf:params:xml:ns:fee-0.9';
export const CHARGE = 'http://www.unitedtld.com/epp/charge-1.0';
const STORE = 'http://www.verisign-grs.com/epp/namestoreExt-1.1';
const BR = 'urn:ietf:params:xml:ns:brdomain-1.0';
const MAX_FRAME = 256 * 1024;

function invalid(): never {
  throw new ProviderError('Invalid EPP session or response');
}

export class Element {
  readonly children: Element[] = [];
  text = '';
  constructor(private readonly tag: SaxesTagNS) {}
  attr(key: string) { return this.tag.attributes[key]?.value; }
  all(name: string, uri = EPP) {
    return this.children.filter(child => child.tag.uri === uri && child.tag.local === name);
  }
  one(name: string, uri = EPP) {
    const matches = this.all(name, uri);
    if (matches.length > 1) invalid();
    return matches.at(0);
  }
}

// RFC 5734 counts the four length bytes. Reject an invalid length before
// allocating the payload. XML namespaces matter, e.g. fee:cd and domain:cd.
async function readFrame(source: AsyncIterator<Buffer>, namespace: string): Promise<Element> {
  const header = Buffer.alloc(4);
  let buffer = header;
  let offset = 0;
  for (;;) {
    const part = await source.next();
    if (part.done) invalid();
    const chunk = part.value;
    let start = 0;
    while (start < chunk.length) {
      const count = chunk.copy(buffer, offset, start);
      offset += count;
      start += count;
      if (offset < buffer.length) continue;
      if (buffer === header) {
        const length = header.readUInt32BE();
        if (length <= 4 || length > MAX_FRAME) invalid();
        buffer = Buffer.alloc(length - 4);
        offset = 0;
      } else {
        // No pipelining. Never accept unsolicited frames as a future answer.
        if (start !== chunk.length) invalid();
        return parseFrame(buffer, namespace);
      }
    }
  }
}

export function parseFrame(buffer: Buffer, namespace: string): Element {
  const parser = new SaxesParser({ xmlns: true });
  let root: Element | undefined;
  const stack: Element[] = [];
  parser.on('doctype', invalid);
  parser.on('opentag', tag => {
    if (stack.length > 24) invalid();
    if (!stack.length && (tag.local !== 'epp' || tag.uri !== namespace)) invalid();
    const element = new Element(tag.uri === namespace ? { ...tag, uri: EPP } : tag);
    if (stack.length) stack.at(-1)!.children.push(element);
    else {
      root = element;
    }
    stack.push(element);
  });
  parser.on('closetag', () => stack.pop());
  const append = (value: string) => { if (stack.length) stack.at(-1)!.text += value; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(buffer)).close();
  if (!root || root.children.length !== 1) invalid();
  return root;
}

function escapeXml(s: string) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export interface Session {
  host: string;
  port: number;
  cert?: Buffer;
  key?: Buffer;
  ca?: Buffer;
  language: 'en' | 'vi';
  clientId: string;
  password: string;
  product?: string;
  organization?: string;
  fees?: boolean;
  feeDraft?: string;
  requireFee?: boolean;
  charges?: boolean;
  afnic?: boolean;
  punktum?: boolean;
  hkirc?: boolean;
  norid?: boolean;
  domainUri: string;
  objectUris?: string[];
}

function requestFees(version: string, names: string[]) {
  const operations = ['create', 'renew', 'transfer'];
  const object = version === FEE_05 ? 'domain' : 'object';
  const key = version === FEE_05 ? 'name' : 'objID';
  const body = version === FEE ? operations.map(op => `<fee:command name="${op}"/>`)
    : names.flatMap(name => operations.map(op =>
      `<fee:${object}><fee:${key}>${escapeXml(name)}</fee:${key}><fee:command>${op}</fee:command>` +
      `<fee:period unit="y">1</fee:period></fee:${object}>`));
  return `<fee:check xmlns:fee="${version}">${body.join('')}</fee:check>`;
}

// No arbitrary command API. The optional RFC 8748 operation names only request
// fee information inside a domain check. They never initiate transformations.
export async function checkSession(options: Session, names: string[]): Promise<Element> {
  spendRequest();
  const socket = tls.connect({
    host: options.host, port: options.port, servername: options.host,
    minVersion: 'TLSv1.2', rejectUnauthorized: true, cert: options.cert, key: options.key, ca: options.ca,
  });
  const timer = setTimeout(() => socket.destroy(new Error('EPP timeout')), 6000);
  const incoming = socket[Symbol.asyncIterator]();
  const namespace = options.domainUri === EE_DOMAIN ? EE_EPP : EPP;
  const send = async (body: string, expected = '1000') => {
    const transaction = randomUUID();
    const xml = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><epp xmlns="${namespace}"><command>${body}<clTRID>${transaction}</clTRID></command></epp>`);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(4 + xml.length);
    socket.write(Buffer.concat([header, xml]));
    const response = (await readFrame(incoming, namespace)).one('response');
    if (response?.one('trID')?.one('clTRID')?.text !== transaction) invalid();
    if (response.one('result')?.attr('code') !== expected) {
      throw new ProviderError('EPP command rejected by registry');
    }
    return response;
  };

  try {
    const menu = (await readFrame(incoming, namespace)).one('greeting')?.one('svcMenu');
    if (!socket.authorized || !menu || !menu.all('version').some(v => v.text === '1.0') ||
        !menu.all('lang').some(v => v.text === options.language)) invalid();
    const requested = options.domainUri === CZ_DOMAIN
      ? [CZ_DOMAIN, 'http://www.nic.cz/xml/epp/contact-1.6', 'http://www.nic.cz/xml/epp/nsset-1.2', 'http://www.nic.cz/xml/epp/keyset-1.3']
      : [options.domainUri, ...options.objectUris ?? ['urn:ietf:params:xml:ns:contact-1.0', 'urn:ietf:params:xml:ns:host-1.0']];
    if (options.hkirc) requested.push('urn:ietf:params:xml:ns:tracking-1.0');
    const objects = requested.filter(uri => menu.all('objURI').some(v => v.text === uri));
    if (!objects.includes(options.domainUri)) invalid();
    const supported = menu.one('svcExtension')?.all('extURI').map(n => n.text) ?? [];
    const extensions: string[] = [];
    if (options.product) extensions.push(STORE);
    if (options.organization) extensions.push(BR);
    const feeVersion = options.fees && (supported.includes(FEE) ? FEE :
      options.feeDraft && supported.includes(options.feeDraft) ? options.feeDraft : undefined);
    if (options.requireFee && !feeVersion) invalid();
    if (feeVersion) extensions.push(feeVersion);
    if (options.charges && supported.includes(CHARGE)) extensions.push(CHARGE);
    if (options.punktum) extensions.push('urn:dkhm:params:xml:ns:dkhm-4.5');
    if (options.hkirc) extensions.push('urn:ietf:params:xml:ns:ext-1.0');
    if (options.norid) {
      const uris = ['epp-1.0', 'domain-1.1', 'result-1.0'].map(ext => 'http://www.norid.no/xsd/no-ext-' + ext);
      extensions.push(...uris.filter(uri => supported.includes(uri)));
    }
    if (options.afnic) {
      // Afnic publishes two URI forms. Select only the one actually advertised.
      const frnic = ['http://www.afnic.fr/xml/epp/frnic-2.0', 'urn:ietf:params:xml:ns:epp:frnic-2.0']
        .find(uri => supported.includes(uri));
      if (!frnic || objects.length !== 3) invalid();
      extensions.push('urn:ietf:params:xml:ns:rgp-1.0', frnic);
    }
    if (!extensions.every(uri => supported.includes(uri))) invalid();
    const svcs = objects.map(uri => `<objURI>${uri}</objURI>`).join('');
    const ext = extensions.map(uri => `<extURI>${uri}</extURI>`).join('');
    await send(`<login><clID>${escapeXml(options.clientId)}</clID><pw>${escapeXml(options.password)}</pw>` +
      `<options><version>1.0</version><lang>${options.language}</lang></options>` +
      `<svcs>${svcs}${ext ? `<svcExtension>${ext}</svcExtension>` : ''}</svcs></login>`);
    const namesXml = names.map(name => `<domain:name>${escapeXml(name)}</domain:name>`).join('');
    const routing = options.product ? `<ns:namestoreExt xmlns:ns="${STORE}"><ns:subProduct>${escapeXml(options.product)}</ns:subProduct></ns:namestoreExt>` : '';
    const feeCheck = feeVersion ? requestFees(feeVersion, names) : '';
    const br = options.organization ? `<br:check xmlns:br="${BR}"><br:organization>${escapeXml(options.organization)}</br:organization></br:check>` : '';
    const extra = routing + feeCheck + br;
    const schema = options.domainUri === CZ_DOMAIN ? ` xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${CZ_DOMAIN} domain-1.4.5.xsd"` : '';
    const response = await send(`<check><domain:check xmlns:domain="${options.domainUri}"${schema}>${namesXml}</domain:check></check>` +
      (extra ? `<extension>${extra}</extension>` : ''));
    await send('<logout/>', '1500');
    if (options.product && response.one('extension')?.one('namestoreExt', STORE)?.one('subProduct', STORE)?.text !== options.product) invalid();
    return response;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
