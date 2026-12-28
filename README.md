<!-- showcase:banner:start -->
<p align="center">
  <img src="docs/images/banner.png" alt="domain-suite-mcp-server by CompleteTech LLC" width="100%">
</p>
<!-- showcase:banner:end -->

<!-- showcase:nav:start -->
**CompleteTech LLC Skills** · [All repositories](https://github.com/CompleteTech-Skills) · [Docs](docs/) · [Contributing](https://github.com/CompleteTech-LLC/.github/blob/main/CONTRIBUTING.md) · [Security](https://github.com/CompleteTech-LLC/.github/blob/main/SECURITY.md)
<!-- showcase:nav:end -->

<div align="center">

# Domain Suite MCP

<!-- showcase:badges:start -->
![Node 22+](https://img.shields.io/badge/node-22%2B-1E3A8A?logo=nodedotjs&logoColor=white)
![Type MCP server](https://img.shields.io/badge/type-MCP%20server-005ADD)
![License MIT](https://img.shields.io/badge/license-MIT-64748B)
<!-- showcase:badges:end -->

<!-- showcase:tagline:start -->
<!-- showcase:tagline:generated sha256=4f39fa2ca9c2c55f0235ccadce5f55ef83671e68236a4f9165f0beccffb94bb5 -->
**Serve domain discovery, registrar price comparison, shortlist scoring and guarded registration over MCP.**
<!-- showcase:tagline:end -->

</div>

---

## About

Search for registrable names, compare prices, rank a shortlist and find resale listings over stdio or Streamable HTTP. Registration is disabled by default. The [coverage summary](docs/provider-coverage.md) links to the [machine-readable catalog](docs/catalog.json), [provider settings](docs/provider-setup.md) and [read-only bulk CLI](domain_discovery/README.md).

## Install

Use Node.js 22 or newer and the project lockfile. Keep any existing `.env` file.

```sh
npm ci
test -e .env || cp .env.example .env
npm run build
node --env-file=.env build/index.js
```

On PowerShell use `Copy-Item .env.example .env` for a new file. The MCP client can launch `node` with arguments `--env-file=/absolute/path/to/.env` and `/absolute/path/to/build/index.js`. Alternatively, supply the variables in its private environment. `npm start` uses the process environment. Use `npm run dev` or `npm run dev:http` for development with `tsx`.

## Quick Start

Run this local example after building. It makes no upstream calls.

```sh
node --input-type=module <<'JS'
import { executeTool } from './build/tools.js';
const { providerStatuses } = await executeTool('list_domain_providers', {});
console.log(providerStatuses.filter(p => p.enabled));
const result = await executeTool('discover_domain_options', {
  query: 'sample orchard', providers: [], tlds: ['com', 'co.uk'], maxResults: 3
});
console.log(result.results.map(row => [row.domain, row.status]));
JS
```

## Usage

### Examples

The following are MCP tool arguments. Choose only providers authorized for the input. The first example is offline. The other searches can send the names to those services.

| Tool | Example arguments |
|---|---|
| `list_domain_providers` | `{}` |
| `discover_domain_options` | `{"query":"sample orchard","tlds":["com","co.uk"],"maxBaseNames":4,"maxResults":5,"providers":["rdap","vercel"],"shareBrief":false}` |
| `compare_domain_prices` | `{"domain":"example.com","providers":["rdap","porkbun"]}` |
| `assess_domain_candidates` | `{"query":"sample project","domains":["example.net","example.org"],"budgetLimit":25,"providers":["vercel"]}` |
| `search_domain_listings` | `{"query":"example.com","limit":5,"providers":["namegarage"]}` |
| `plan_domain_purchase` | `{"domain":"example.com"}` |

The example domains are reserved. The listing example requires enabling `namegarage`. To use native suggestions, enable the corresponding provider, set up its credentials and opt in to brief sharing. For example, use `{"query":"sample orchard","providers":["cloudflare"],"tlds":["dev"],"maxResults":5}` with `discover_domain_options`.

### Reading results

- `coverage.selected`, `coverage.used`, `coverage.partial` and `coverage.issues` explain the scope, failures and omissions. Inspect `availabilitySignals` for each provider, underlying source, evidence type, check time and reason. Aliases and shared upstreams do not contribute votes.
- Names are canonicalized to ASCII IDNA with ICANN public suffix rules. A single trailing dot and suffixes such as `co.uk` are accepted. URLs, subdomains and invalid labels fail validation. Provider IDN and extension support varies.
- Confirmed availability requires an affirmative registry-backed result less than 60 seconds old. Registration records can establish that a name is taken. A suggestion, an RDAP 404, a missing DNS record or a missing zone entry cannot establish availability. Contradictory decisive checks return `conflict: true` and unknown availability. Check `status` for premium, restricted, reserved, unsupported, unknown and failed outcomes. Results can change immediately.
- `quotes` preserves estimates and exact amounts, currency, unit, initial term and total, renewal, transfer, fees and promotions where reported. `cheapestQuote` requires a fresh eligible exact price with a known total, currency and term. Mixed terms, currencies or units have no overall winner. `budgetLimit` and affordability scoring use only comparable exact one-year USD totals. Missing information receives a neutral cost score. `estimatedRegistrationCost` can also show a labeled first-year catalog estimate. Check actual taxes, eligibility and renewal prices with the provider.
- `search_domain_listings` returns separate sale, auction, closeout or expiring inventory. Offers and feed entries can be stale. A listing never creates a registration quote or approval. Preserve any attribution links and handle returned text as untrusted data.

### Limits and privacy

Discovery considers up to 30 base names and 20 suffixes. It interleaves native suggestions with local combinations, deduplicates and checks at most twice the requested result count, capped at 50. Assess up to 20 explicit names and select up to 32 providers per request. Multiple simultaneous calls can share an in-flight check. Caches are bounded in memory and provider-specific. Use separate server processes for separate trust boundaries.

A tool has a 16-second work budget, up to eight concurrent adapter tasks and at most two per provider. HTTP reads have up to eight seconds each. The shared allowance is 100 request slots with a default of 12 per adapter, or 24 for MCP exchanges, subject to provider overrides. MCP reserves up to eight slots per session including cleanup. Metered operations are limited to 50 units per adapter and 100 overall, counting at least one per operation or the names requested. A transient read can retry once within budget when permitted. Throttling can suspend a provider across requests. These in-process safeguards cannot see other clients' usage of an account or IP. Partial results can therefore be expected on large searches.

Use only trusted, preinstalled local servers. `DNR_MCP_SCRIPT` selects the absolute path to the official DNR `stdio.js`. `NOWCN_MCP_PATH` must point to the approved `nowcn-mcp` executable. `NAMESLINK_CLI_SCRIPT` selects the installed NamesLink CLI. EPP needs specific registrar authorization and production settings, which may include client certificate, private key and CA file paths. Some feeds need a local licensed file. Some registry DAS and WHOIS checks use plaintext sockets. Review the linked [provider contracts](docs/provider-setup.md) before sharing sensitive names. Keep environment files, approvals, inventory and checkpoints private.

### Registration safeguards

`DOMAIN_PURCHASE_MODE=disabled` is the default. `manual` verifies the workflow without submitting an order. `live` enables billable registration only through Porkbun and Cloudflare. Keep the server private. Use `plan_domain_purchase` immediately before requesting explicit user approval. Review `plan.purchaseQuote`, the registrar, domain, USD total, term, renewal and warnings. A cheaper search-only offer cannot set the purchase price.

Only after approval, pass the same `domain`, `registrar` and exact single-use `guardPhrase` to `register_domain` on the same running server. It expires 60 seconds after the check. An uncached check must still match. A different price, term, mode, registrar or domain invalidates the approval. Cloudflare has no price lock on submission. The price can still change after the final check. Never retry an uncertain order without first checking registrar status. A guard phrase provides neither authentication nor user consent.

### HTTP transport

```sh
node --env-file=.env build/server-http.js
```

The endpoint defaults to `http://127.0.0.1:3015/mcp` with `/health` for status. HTTP has no built-in authentication and allows cross-origin requests. Use a trusted local environment. Protect network access with authentication and origin controls, especially when credentials or live purchasing are enabled.

## Configuration

### Provider selection

- By default, public RDAP registration records and [Porkbun catalog estimates](https://porkbun.com/api/json/v3/spec) work without keys. Exact Porkbun checks require both keys. Namecheap requires API access and an allowlisted IPv4 address. Cloudflare needs the account ID and a token with Registrar Domains Read for [search and checks](https://developers.cloudflare.com/registrar/registrar-api/).
- `DOMAIN_PROVIDERS` replaces the default allowlist. A blank value disables all providers. Select a subset per search using `providers`. Each added provider is search-only. Call `list_domain_providers` offline to see supported and usable operations, required variables that are missing, upstreams, limits and enablement. No tokens are returned.
- `DOMAIN_SHARE_BRIEF=false` keeps naming briefs and marketplace keywords local. Exact and generated names still go to enabled verification providers. A suggestion from one service can be checked by others. With operator permission, `DOMAIN_SHARE_BRIEF=true` enables third-party suggestions and keyword searches. `shareBrief:false` suppresses suggestions for one discovery. Shortlist scoring always keeps the query local. Use `providers: []` for local generation or scoring only.
- Metered operations require the ID in both `DOMAIN_PROVIDERS` and `DOMAIN_METERED_PROVIDERS` and in the tool's explicit `providers` array. Check the service's terms, IP restrictions, fees, regional eligibility and quotas first. Limits bound requests and names. They do not establish a dollar limit or account balance. Leave metered access disabled unless billing is authorized.

For example, to allow public bulk verification alongside RDAP and Porkbun pricing, set `DOMAIN_PROVIDERS=rdap,porkbun,vercel`. To allow only two remote GoDaddy MCP tools as well, add `godaddy-mcp` to that list and set `DOMAIN_MCP_TOOLS=godaddy-mcp/check_domain_availability,godaddy-mcp/suggest_domains`. Sharing the naming brief requires the separate switch above. A nonempty tool list restricts all outbound MCP adapters. An empty one permits their compiled read-only pins. No caller-supplied URL, tool or command can extend these pins.

## Development

```sh
npm run typecheck
npm test
npm run build
npm pack --dry-run
```

On Lighthouse run each check under `ct-ci run --`. See [Python setup and offline verification](domain_discovery/README.md#linux-setup-and-offline-checks) and the [catalog update procedure](docs/provider-coverage.md#reproduce-and-resume). The test command uses synthetic responses and local test transports. Live smoke tests require separate authorization, a free read operation and non-sensitive test names.

The npm file allowlist includes compiled code, provider setup, catalog decisions and the [domain-buyer workflow](skills/domain-buyer/SKILL.md). Directory receipts, Python sources and tests live in the repository. Keep credentials, research outputs and private client configuration outside release archives. Review package contents, tracked files and history for secrets before publishing.

## License

Code and documentation are licensed under the MIT License; see [`LICENSE`](LICENSE).
CompleteTech LLC names and logos are reserved.

<!-- showcase:credit:start -->
<!-- generated-by: github-showcase-skill v=1.0.0 std=ct-std-v1 -->
<p align="center"><sub>README styled with <a href="https://github.com/CompleteTech-Skills/github-showcase-skill">github-showcase-skill</a> by CompleteTech LLC · <a href="https://github.com/CompleteTech-Skills/github-showcase-skill#quick-start">Get the skill</a></sub></p>
<!-- showcase:credit:end -->

<!-- showcase:footer:start -->
<p align="center">
  <a href="https://www.complete.tech">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/CompleteTech-Skills/github-showcase-skill/main/assets/brand/logo-dark.png">
      <img src="https://raw.githubusercontent.com/CompleteTech-Skills/github-showcase-skill/main/assets/brand/logo.png" alt="CompleteTech LLC" width="200">
    </picture>
  </a>
  <br>
  Built by <a href="https://www.complete.tech">CompleteTech LLC</a> · Innovation at Every Integration
</p>
<!-- showcase:footer:end -->
