import type { Price } from '../../types.js';
import { money } from '../base.js';
import { CHARGE, FEE, FEE_05, type Element } from './session.js';

function rows(extension: Element, domain: string, uri: string) {
  const data = extension.one('chkData', uri);
  const key = uri === CHARGE || uri === FEE_05 ? 'name' : 'objID';
  return data?.all('cd', uri).filter(cd =>
    cd.one(key, uri)?.text.trim().replace(/\.$/, '').toLowerCase() === domain
  ) ?? [];
}

export function premiumClass(extension: Element, domain: string): boolean {
  const matches = rows(extension, domain, FEE);
  return matches.length === 1 && ['true', '1'].includes(matches[0].attr('avail') ?? '') &&
    matches[0].one('class', FEE)?.text.trim().toLowerCase() === 'premium';
}

// RFC 8748 includes every matching fee and credit. CentralNic draft 0.5
// promotions instead send an additional fee with a negative amount.
function net(row: Element, uri: string) {
  const fees = row.all('fee', uri);
  if (!fees.length) return;
  let total = 0;
  let discount = false;
  for (const part of [...fees, ...row.all('credit', uri)]) {
    const signed = part.text.trim();
    const negative = signed.startsWith('-');
    if (negative && fees.includes(part) && uri !== FEE_05) return;
    if (!negative && !fees.includes(part)) return;
    if (!/^-?\d{1,9}(?:\.\d{1,6})?$/.test(signed)) return;
    total += Math.round(Number(signed) * 1e6);
    discount ||= negative;
  }
  if (total < 0 || !Number.isSafeInteger(total)) return;
  return { amount: total / 1e6, discount };
}

/** Do not infer a minimum term from the registry's default period. */
export function feeQuote(extension: Element, domain: string, draft?: string): Price | undefined {
  const data = extension.one('chkData', FEE);
  const uri = data ? FEE : draft;
  if (!uri) return;
  const matches = rows(extension, domain, uri);
  const current = uri === FEE;
  if (current && (matches.length !== 1 || !['1', 'true'].includes(matches[0].attr('avail') ?? ''))) return;
  const command = (name: string) => {
    const candidates = current
      ? matches[0].all('command', FEE).filter(row => row.attr('name') === name)
      : matches.filter(row => row.one('command', uri)?.text.trim() === name);
    if (candidates.length !== 1) return;
    const row = candidates[0];
    if (row.one('reason', uri) || row.attr('phase') || row.attr('subphase')) return;
    const currency = (data ?? row).one('currency', uri)?.text.trim();
    if (!currency || !/^[A-Z]{3}$/.test(currency) || currency === 'XXX') return;
    const period = row.one('period', uri);
    const years = Number(period?.text);
    if (period?.attr('unit') !== 'y' || !Number.isSafeInteger(years) || years < 1) return;
    const price = net(row, uri);
    if (!price) return;
    return { ...price, years, currency, tier: row.one('class', uri)?.text.trim() };
  };
  const create = command('create');
  if (!create) return;
  const { currency } = create;
  const renew = command('renew');
  const transfer = command('transfer');
  const tier = (create.tier ?? matches[0].one('class', uri)?.text.trim())?.toLowerCase();
  return {
    currency, registrationCost: create.years === 1 ? create.amount : undefined,
    minimumRegistrationYears: create.years === 1 ? 1 : undefined,
    totalInitialCost: create.amount,
    renewalCost: renew?.years === 1 && renew.currency === currency ? renew.amount : undefined,
    transferCost: transfer?.years === 1 && transfer.currency === currency ? transfer.amount : undefined,
    premium: tier === 'premium' ? true : tier === 'standard' ? false : undefined,
    promotion: create.discount ? 'Registry credit included' : undefined,
    unit: 'registry wholesale',
    note: `Registry create fee for ${create.years} year(s) before registrar markup.`,
  };
}

/** Charge-1.0 does not carry a currency or term. Do not infer either. */
export function chargeQuote(extension: Element, domain: string): Price | undefined {
  const matches = rows(extension, domain, CHARGE);
  if (matches.length !== 1) return;
  const sets = matches[0].all('set', CHARGE);
  if (sets.length !== 1 || sets[0].one('type', CHARGE)?.text.trim() !== 'price') return;
  const amounts = sets[0].all('amount', CHARGE);
  const price = (command: string) => {
    const values = amounts.filter(node => node.attr('command') === command);
    if (values.length === 1) return money(values[0].text);
  };
  const totalInitialCost = price('create');
  if (totalInitialCost === undefined) return;
  return {
    currency: 'UNKNOWN', totalInitialCost, renewalCost: price('renew'), transferCost: price('transfer'),
    premium: sets[0].one('category', CHARGE)?.text.trim() === 'premium' ? true : undefined,
    unit: 'registry wholesale', note: 'Registry charge. Currency and term require the registrar agreement.',
  };
}
