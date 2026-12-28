// Every provider test installs its own mock. Only the local transport test
// needs real HTTP. Fail an accidental external request even if an adapter
// catches the thrown exception and reports partial coverage.
const localFetch = globalThis.fetch;
globalThis.fetch = async (target, init) => {
  const url = new URL(target instanceof Request ? target.url : target);
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/mcp') {
    return localFetch(target, init);
  }
  process.exitCode = 1;
  throw new Error('Unexpected unmocked HTTP request');
};
