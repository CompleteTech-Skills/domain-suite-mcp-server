import { basename, dirname, isAbsolute } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema, ListToolsResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { ProviderError, request, reserveSession, spendRequest } from '../../http.js';

// These pins come exclusively from adapter code. Operator configuration may
// narrow the set further. Neither a brief nor tools/list can add a destination.
type Pin = { id: string; tool: string } & (
  | { url: string; tokenEnv?: string; header?: string }
  | { id: 'dnr'; scriptEnv: 'DNR_MCP_SCRIPT' }
  | { id: 'nowcn'; executableEnv: 'NOWCN_MCP_PATH' }
);

const fail = () => new ProviderError('Upstream MCP tool unavailable or invalid');
const maxBytes = 2 * 1024 * 1024;

function allowedTool(id: string, tool: string) {
  const allowed = process.env.DOMAIN_MCP_TOOLS?.trim();
  return !allowed || allowed.split(',').map(s => s.trim()).includes(`${id}/${tool}`);
}

function transportFor(pin: Pin, signal: AbortSignal) {
  if (!allowedTool(pin.id, pin.tool)) throw fail();

  if (!('url' in pin)) {
    const script = 'scriptEnv' in pin;
    const target = process.env[script ? pin.scriptEnv : pin.executableEnv] ?? '';
    const filenames = script ? ['stdio.js'] : ['nowcn-mcp', 'nowcn-mcp.exe'];
    if (!isAbsolute(target) || !filenames.includes(basename(target))) throw fail();
    spendRequest();
    // The SDK normally inherits a small set of shell environment variables.
    // Neither server needs them. Never forward the parent environment or stderr.
    return new StdioClientTransport({
      command: script ? process.execPath : target,
      args: script ? ['--', target] : [],
      cwd: dirname(target),
      env: Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map(name => [name, ''])),
      stderr: 'ignore',
      maxBufferSize: maxBytes,
    });
  }

  const url = new URL(pin.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw fail();
  const headers = new Headers();
  if (pin.tokenEnv) {
    const token = process.env[pin.tokenEnv]?.trim();
    if (!token) throw fail();
    const header = pin.header ?? 'Authorization';
    headers.set(header, header.toLowerCase() === 'authorization' ? `Bearer ${token}` : token);
  }

  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers, redirect: 'error' },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    fetch: async (target, init) => {
      if (new URL(target instanceof Request ? target.url : target).href !== url.href) throw fail();
      const method = init?.method ?? 'GET';
      const deadline = method === 'DELETE' ? AbortSignal.timeout(1000) : signal;
      const res = await request(url, {
        ...init, redirect: 'error',
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }, method === 'POST' ? [] : [405], { retry: false });
      if (!res.body) return res;
      let size = 0;
      // Bound both JSON and streaming responses, including chunked transfers.
      const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > maxBytes) throw fail();
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: res.status, headers: res.headers });
    },
  });
}

async function findTool(client: Client, pin: Pin, signal: AbortSignal): Promise<Tool> {
  let cursor: string | undefined;
  let catalog: Tool | undefined;
  for (let page = 0; page < 3; page++) {
    // Only validate the selected tool's schemas, never compile the entire catalog.
    const list = await client.request({ method: 'tools/list', params: { cursor } }, ListToolsResultSchema, { signal });
    const matches = list.tools.filter(t => t.name === pin.tool);
    if (matches.length > 1) throw fail();
    if (matches.length) return matches[0];
    // Spaceship catalog mode hides marketplace search. Its documented
    // read-only dispatcher is restricted to this one pinned operation.
    if (pin.id === 'spaceship-mcp' && pin.tool === 'marketplace_listings_search' &&
        allowedTool(pin.id, 'catalog_execute_read')) {
      catalog ??= list.tools.find(t => t.name === 'catalog_execute_read');
    }
    cursor = list.nextCursor;
    if (!cursor) break;
  }
  if (catalog) return catalog;
  throw fail();
}

export async function callMcp<T>(
  pin: Pin,
  args: Record<string, unknown>,
  parse: (value: unknown) => T,
): Promise<T> {
  // Reserve initialize, initialized, GET, three pages, call and DELETE before
  // opening a remote session. Stdio accounts for its own subprocess instead.
  const run = () => session(pin, args, parse);
  return 'url' in pin ? reserveSession(8, run) : run();
}

async function session<T>(
  pin: Pin,
  args: Record<string, unknown>,
  parse: (value: unknown) => T,
): Promise<T> {
  const signal = AbortSignal.timeout(8000);
  const transport = transportFor(pin, signal);
  const client = new Client({ name: 'domain-suite', version: '0.1.0' }, { capabilities: {} });

  try {
    await client.connect(transport, { signal });
    if (!client.getServerCapabilities()?.tools) throw fail();
    const tool = await findTool(client, pin, signal);
    const input = tool.name === pin.tool ? args : { tool: pin.tool, arguments: args };
    const { inputSchema, outputSchema, annotations } = tool;
    if (annotations?.readOnlyHint === false || annotations?.destructiveHint === true ||
        !Object.keys(input).every(key => Object.hasOwn(inputSchema.properties ?? {}, key)) ||
        JSON.stringify([inputSchema, outputSchema]).length > 64_000 ||
        !new CfWorkerJsonSchemaValidator().getValidator(inputSchema)(input).valid) throw fail();

    const validate = outputSchema && new CfWorkerJsonSchemaValidator().getValidator(outputSchema);
    const result = CallToolResultSchema.parse(
      await client.callTool({ name: tool.name, arguments: input }, undefined, { signal }),
    );
    if (result.isError || (validate && !validate(result.structuredContent).valid)) throw fail();
    if (result.structuredContent) return parse(result.structuredContent);
    if (result.content.length !== 1 || result.content[0].type !== 'text') throw fail();

    const value = result.content[0].text;
    // Older servers return a single text block. Never act on text, metadata,
    // resources or server instructions. The adapter extracts only known fields.
    return parse(/^[\s]*[\[{]/.test(value) ? JSON.parse(value) : value);
  } catch (error) {
    // SDK errors may contain entire tool responses, request URLs or echoes.
    if (error instanceof ProviderError) throw error;
    throw fail();
  } finally {
    if (transport instanceof StreamableHTTPClientTransport) {
      await transport.terminateSession().catch(() => {});
    }
    await client.close().catch(() => {});
  }
}
