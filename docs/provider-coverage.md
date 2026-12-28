# Domain search coverage

Reviewed 2026-12-27, America/New_York. Use the [provider settings](provider-setup.md) to choose an adapter, the [MCP examples](../README.md#examples) to run it and the [CLI guide](../domain_discovery/README.md#verification-providers) for checkpointed checks. All additional providers are opt-in and search-only.

## What was reviewed

| Catalog measure | Count |
|---|---:|
| Screened contract records | 1,239 |
| Duplicate referrals, aliases or wrappers | 177 |
| Additional access paths grouped with an implemented service | 62 |
| Distinct service or operation decisions | 1,000 |
| Implemented service groups | 406 |
| Blocked operations | 269 |
| Excluded operations | 325 |

The [catalog index](catalog.json) links 63 [decision files](providers/) and their [source records](sources/). Each entry covers the documented operation at its stated scope. Distinct decisions are the sum of implemented groups, blockers and exclusions. One operator can have a supported service and a different blocked or excluded operation. The counts describe the reviewed sources and do not measure all registrars worldwide.

The 406 groups have **468 selectable adapter IDs**. Grouping in `alternatives` combines related credentials, products and transports. Keep independently priced reseller accounts separate. A wrapper providing only a repeat of an existing contract is a duplicate. A separate supported access path may warrant its own adapter. Shared registry, reseller and RDAP data does not count as independent confirmation. Consult `sharedUpstreams` and the individual results for dynamically selected upstreams.

| Public operation | Adapter IDs |
|---|---:|
| Exact name check | 412 |
| Multi-name check | 227 |
| Native suggestions | 159 |
| Catalog estimate | 146 |
| Name-specific price | 176 |
| Sale, auction or expiring inventory | 110 |

Operations overlap. A check can be indirect, lack a price or return restricted names. Some names have no comparable exact price. The [bulk manifest](bulk-providers.json) contains 207 allowed check paths, including the native Cloudflare and Porkbun paths. Python also handles RDAP and DNS directly, for 209 CLI choices. Some batch services accept only explicit shortlists. Credential, scope, fee and permission limits apply even when a service is listed.

**Verification** used synthetic contracts for all 468 registered adapters and documentation for the other 771 decisions. The test command checks 1,230 attributed operation results, including separate batch evidence, and exercises both inbound transports and a simulated upstream MCP server. Sandbox checks 0. Production checks 0. No order, account change or paid lookup was attempted. Some documentation specifies individual fields without a complete envelope. The decision files flag these assumptions. Check them in an authorized environment before relying on an adapter.

## Directory reconciliation

| Primary seed | Snapshot and screening |
|---|---|
| [ICANN accredited registrars](https://www.icann.org/en/contracted-parties/accredited-registrars/list-of-accredited-registrars) | 3,330 IDs grouped into 713 advertised hosts and one record without a site |
| [IANA registrar IDs](https://www.iana.org/assignments/registrar-ids/registrar-ids.xhtml) | 4,515 rows, 3,328 accredited, two ICANN-only IDs retained |
| [IANA root](https://www.iana.org/domains/root/db) and [RDAP bootstrap](https://data.iana.org/rdap/dns.json) | 1,603 root rows, 1,434 active generic or country-code suffixes, 1,203 with HTTPS RDAP, two HTTP-only and 229 without an entry |
| [Official MCP Registry](https://registry.modelcontextprotocol.io/) | 108,649 latest rows across 1,087 pages, 106,981 active, 591 broad matches. After joining targeted searches, 703 publisher names were queued. |

See [snapshot hashes, queries and pagination](sources/directories.json) and the [directory queue](sources/directory-queue.jsonl). The offline join finds possible links for 318 of 714 registrar groups, 70 of 825 root groups and 435 of 703 MCP names. A link is a review hint. A missing link can mean a different hostname or generic RDAP coverage. The queue retains the original IDs, suffixes and MCP versions so a search miss can be revisited.

The [independent multilingual search](sources/independent.json) records eight rounds. Later rounds found TPP Wholesale, Domain.af, APIFreaks, Axelname and Tencent's international contract. The eighth round returned no new eligible operation. Regional host reviews, registry rules, supported SDKs, command-line tools and first-party versus community MCP findings are recorded in the individual source files. Search-only leads include 220 metadata names screened by name in [the last broad MCP group](sources/mcp-gap3.json). They received no individual contract decision.

## Reproduce and resume

Start in the checkout with Node 22+, the lockfile and the [project Python 3.13 environment](../domain_discovery/README.md#linux-setup-and-offline-checks). To refresh public directory metadata, run `python scripts/snapshot-sources.py --refresh` followed by `python scripts/snapshot-sources.py --scan-mcp`. The latter continues from its saved cursor. A refresh replaces the directory snapshots and queue. Keep the existing receipt for comparison. No provider tools are invoked. Repeat the source-specific queries, review official documentation and update the relevant decisions by stable ID.

The following steps use the local snapshots. Both generators overwrite tracked files, including `.env.example`. On Lighthouse use `ct-ci run --` for each check.

```sh
python scripts/snapshot-sources.py --reconcile
npm run sync:bulk
npm run sync:catalog
npm run typecheck
npm test
npm run build
npm pack --dry-run
python -m pytest -q domain_discovery/tests
```

To resume blocked contracts, run this offline filter and follow each `unblock` instruction. For instance, NameAction needs a supported production response, Flazio needs a method and schema, and paid job runners that create remote data need a read-only alternative. Missing credentials alone do not prevent a fixture implementation.

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
const read = path => JSON.parse(readFileSync('docs/' + path, 'utf8'));
for (const group of read('catalog.json').shards) {
  for (const c of read(group.path)) {
    if (c.decision === 'blocked') console.log(c.id, c.reason, c.unblock, c.links[0]);
  }
}
JS
```

For unresolved directory leads, start with the `icann-*`, `hosts-*`, `repeat-*` and `mcp-gap*` [receipts](sources/). Earlier queues describe their own checkpoints. Cross-check later decisions before reopening a lead. Unpublished partner schemas, search-index gaps, account eligibility, fee schedules, endpoint changes and redistribution rights require separate review. The [work log](provider-task.md) records the latest verified batch.
