import net from 'node:net';
import { Duplex } from 'node:stream';
import { mock } from 'node:test';

/** In-memory wire transport. Inspect the CRLF frame and split the answer across reads. */
export function mockTcp(answer: (host: string, port: number, query: string) => string) {
  const stub = mock.method(net, 'createConnection', ({ host, port }: { host: string; port: number }) => {
    const sock = new Duplex({
      read() {},
      write(frame: Buffer, _encoding, callback) {
        try {
          const wire = frame.toString();
          if (!/^[^\r\n]+\r\n$/u.test(wire)) throw new Error('Invalid query framing');
          const body = Buffer.from(answer(host, port, wire.slice(0, -2)));
          sock.push(body.subarray(0, 4));
          sock.push(body.subarray(4));
          sock.push(null);
          callback();
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  });
  return stub.mock;
}
