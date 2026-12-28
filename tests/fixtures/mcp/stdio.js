// Synthetic DNR peer. Real protocol, no service traffic. The test deliberately
// sets additional environment variables to verify the child sees none of them.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

if (process.env.PRIVATE_FIXTURE || process.env.DNR_MCP_SCRIPT || process.env.NAMECHEAP_MCP_TOKEN) process.exit(1);

const server = new McpServer({ name: 'fixture', version: '0.1.0' });
server.registerTool('search_domains', {
  inputSchema: { domains: z.array(z.string()).min(1).max(1000) },
}, async ({ domains }) => ({
  content: [{ type: 'text', text: JSON.stringify({
    available: [domains[0]], taken: [domains[1]], aftermarket: [domains[2]], noInfo: [],
  }) }],
}));
await server.connect(new StdioServerTransport());
