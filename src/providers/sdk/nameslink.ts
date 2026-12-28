import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { splitDomain } from '../../domain-utils.js';
import { spendRequest } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

const run = promisify(execFile);
const row = z.object({
  domainName: z.string(), status: z.enum(['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN', 'ON_SALE']),
  available: z.number().int().nullable(), premium: z.boolean().nullish(),
  registerPrice: z.unknown(), registerCurrency: z.string().nullish(),
  renewPrice: z.unknown(), renewCurrency: z.string().nullish(), displayPrice: z.unknown(),
});
const envelope = z.object({
  apiVersion: z.literal('domain-discovery.nameslink.com/v1'), priceBinding: z.literal('INDICATIVE'),
});
const searchResponse = envelope.extend({ mode: z.literal('SEARCH'), candidates: z.array(z.unknown()).max(50) });
const checkResponse = envelope.extend({ mode: z.literal('CHECK'), results: z.array(z.unknown()).max(20) });

// NamesLink's public CLI owns discovery of its batch path. The endpoint, action
// and entry point are independent of user input. Avoid loading the user's login
// profile, running skill installation, or writing journey history to their home.
async function invoke(op: 'search' | 'check', data: string[], limit?: number) {
  const script = process.env.NAMESLINK_CLI_SCRIPT ?? '';
  if (!isAbsolute(script) || basename(script) !== 'nameslink.mjs' || basename(dirname(script)) !== 'bin') {
    throw new Error('Expected the absolute path to bin/nameslink.mjs');
  }
  const info = JSON.parse(await readFile(join(dirname(script), '..', 'package.json'), 'utf8'));
  if (info.name !== 'nameslink' || info.version !== '1.1.19') throw new Error('Unsupported CLI version');
  const args = ['--', script, 'domain', op, '--json'];
  if (op === 'search') args.push('--limit', String(limit));
  args.push('--', ...data);
  spendRequest();
  const dir = await mkdtemp(join(tmpdir(), 'domain-suite-'));
  try {
    const { stdout } = await run(process.execPath, args, {
      cwd: dir, timeout: 7000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      env: {
        NAMESLINK_ENDPOINT: 'https://www.nameslink.com/api',
        NAMESLINK_CONFIG_DIR: dir, HOME: dir, NAMESLINK_DISABLE_KEYRING: '1',
        NAMESLINK_TELEMETRY_DISABLED: '1', NAMESLINK_NO_SKILL_NOTIFIER: '1',
      },
    });
    const payload = JSON.parse(stdout);
    const items = op === 'search' ? searchResponse.parse(payload).candidates : checkResponse.parse(payload).results;
    return items.flatMap(item => row.safeParse(item).data ?? []);
  } catch {
    throw new Error('NamesLink CLI failed or returned an unsupported response');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const nameslink = defineProvider({
  id: 'nameslink', name: 'NamesLink CLI', upstream: 'nameslink', credentials: ['NAMESLINK_CLI_SCRIPT'],
  estimates: true, batchSize: 20, bulk: false, concurrency: 1, maxRequests: 4,
  notes: ['Operator-installed nameslink 1.1.19. Domain and search inputs appear in local CLI arguments.',
    'The CLI can use multiple public requests per operation. Prices are indicative.'],
  async check(domains) {
    return (await invoke('check', domains)).map(item => {
      const state = item.status === 'AVAILABLE' && item.available === 1 ? item.premium ? 'premium' : 'available'
        : item.status === 'UNAVAILABLE' && item.available === 0 ? 'unavailable'
          : item.status === 'UNKNOWN' ? 'unknown' : 'failed';
      const amount = money(item.registerPrice);
      return result(item.domainName, state, 'registrar', 'CLI check. Registry freshness unspecified.',
        amount === undefined ? undefined : {
          currency: item.registerCurrency ?? 'UNKNOWN', reportedAmount: amount, exact: false,
          renewalTermCost: item.registerCurrency && item.registerCurrency === item.renewCurrency
            ? money(item.renewPrice) : undefined,
          premium: item.premium ?? undefined, note: 'CLI display amount. Term unspecified.',
        });
    });
  },
  async suggest(query, tlds, limit) {
    return (await invoke('search', [query], limit)).filter(item => item.status === 'AVAILABLE' &&
      tlds.includes(splitDomain(item.domainName).tld)).map(item => item.domainName);
  },
  async resale(query, _tlds, limit) {
    return (await invoke('search', [query], limit)).filter(item => item.status === 'ON_SALE')
      .map(item => ({ domain: item.domainName, kind: 'aftermarket', price: money(item.displayPrice) }));
  },
});
