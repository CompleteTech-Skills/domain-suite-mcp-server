// Minimal stateful Streamable HTTP peer for the real SDK client. Requests are
// intercepted by withProvider. All fixtures are synthetic and run offline.
type Handler = (args: Record<string, any>) => unknown;
const params = [
  'domains', 'domain', 'query', 'name', 'names', 'tld', 'tlds', 'keywords', 'keyword', 'q',
  'limit', 'maxResults', 'count', 'offset', 'currency', 'extensions', 'sort', 'type',
  'price', 'filter', 'filters', 'page', 'per_page', 'pageSize', 'max_price', 'min_price',
  'country', 'max_results', 'concept', 'page_size', 'search', 'tool', 'arguments',
];

export function mockMcp(
  tools: Record<string, Handler>,
  schemas: Record<string, Record<string, unknown>> = {},
) {
  return async (req: Request): Promise<Response> => {
    if (req.method === 'DELETE') return new Response(null, { status: 204 });
    if (req.method === 'GET') return new Response(null, { status: 405 });
    const rpc = await req.json() as any;
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: rpc.id, result }, {
      headers: { 'mcp-session-id': 'test-session' },
    });
    switch (rpc.method) {
      case 'initialize':
        return reply({
          protocolVersion: rpc.params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'offline', version: '1' },
        });
      case 'notifications/initialized':
        return new Response(null, { status: 202 });
      case 'tools/list':
        return reply({ tools: Object.keys(tools).map(name => ({
          name, annotations: { readOnlyHint: true },
          inputSchema: schemas[name] ?? { type: 'object', properties: Object.fromEntries(params.map(k => [k, {}])) },
        })) });
      case 'tools/call': {
        const value = await tools[rpc.params.name](rpc.params.arguments);
        if (typeof value === 'string' || Array.isArray(value)) {
          return reply({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
        }
        return reply({ content: [], structuredContent: value });
      }
      default:
        return new Response(null, { status: 400 });
    }
  };
}
