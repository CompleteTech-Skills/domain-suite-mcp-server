// Synthetic Vercel v1 registry response for the two inbound MCP transports.
// Reject every other network request in the child server.
globalThis.fetch = async (target, init) => {
  const req = new Request(target, init);
  if (req.url !== 'https://api.vercel.com/v1/registrar/domains/search' || req.method !== 'POST') {
    throw new Error('Unexpected request');
  }
  const { domains } = await req.json();
  return Response.json({ results: domains.map(domain => ({
    domain, available: true, price: 15, years: 1, premium: false,
  })) });
};
