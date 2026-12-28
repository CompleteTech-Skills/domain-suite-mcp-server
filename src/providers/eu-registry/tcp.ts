/** Single-query registry services. Hosts, ports and query syntax belong to adapters only. */
import net from 'node:net';
import { ProviderError, spendRequest } from '../../http.js';

interface Window { count: number; seconds: number }
interface Query {
  host: string;
  port: number;
  query: string;
  limits?: Window[];
  encoding?: 'latin1' | 'utf8';
}

const recent = new Map<string, number[]>();
const blockedUntil = new Map<string, number>();

export function pauseHost(host: string, seconds: number) {
  blockedUntil.set(host, Math.max(blockedUntil.get(host) ?? 0, Date.now() + seconds * 1000));
}

// Only one process is visible here. Operators must divide IP/account quotas across other users.
export function reserveSlot(host: string, limits: Window[]) {
  const now = Date.now();
  const minTime = now - Math.max(...limits.map(window => window.seconds)) * 1000;
  const history = (recent.get(host) ?? []).filter(ts => ts > minTime);
  if (now < (blockedUntil.get(host) ?? 0) || limits.some(({ count, seconds }) =>
    history.length >= count && history[history.length - count] > now - seconds * 1000)) {
    throw new ProviderError('Registry request limit reached.');
  }
  history.push(now);
  recent.set(host, history);
}

export async function queryTcp({
  host, port, query, limits = [{ count: 60, seconds: 60 }], encoding = 'utf8',
}: Query): Promise<string> {
  if (/[\x00-\x1f\x7f]/u.test(query) || Buffer.byteLength(query) > 512) {
    throw new ProviderError('Invalid registry query.');
  }
  reserveSlot(host, limits);
  spendRequest();
  return new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(fail, 5000);
    function fail() {
      clearTimeout(timer);
      socket.destroy();
      reject(new ProviderError('Registry lookup failed.'));
    }
    socket.once('connect', () => socket.write(query + '\r\n'));
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 65536) return fail();
      chunks.push(chunk);
    });
    socket.once('error', fail);
    socket.once('close', () => {
      if (!socket.readableEnded) fail();
    });
    socket.once('end', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(Buffer.concat(chunks).toString(encoding));
    });
  });
}
