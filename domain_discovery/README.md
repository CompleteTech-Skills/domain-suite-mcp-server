# Dictionary domain discovery

The CLI normalizes full English lexical datasets, generates configurable domain labels, streams public or approved registry data against the inventory, and ranks candidates with retained evidence and independent score components. Registrar operations are read-only.

## Install and run

Use Python 3.13 from the repository root. The input and output directory defaults to `research/dictionary-discovery/`. Keep the downloaded inputs, verification checkpoint, and generated outputs in this local directory.

### Linux setup and offline checks

```sh
uv venv --python 3.13 research/dictionary-discovery/.venv
source research/dictionary-discovery/.venv/bin/activate
uv pip install -r domain_discovery/requirements.txt
npm ci
ct-ci run -- npm run build
python -m domain_discovery providers
ct-ci run -- python -m pytest -q domain_discovery/tests
```

The `ct-ci run --` prefix shares Lighthouse CPU capacity. Omit it on machines without that wrapper. Node 22+ and the compiled bridge are needed for the additional adapters. Python handles Cloudflare, Porkbun, RDAP and DNS directly. The offline tests use fabricated examples, including the [shared Cloudflare and Porkbun fixture](tests/fixtures/bulk.json). They do not validate sandbox or production access.

### PowerShell workflow

The following commands acquire public datasets and illustrate optional, authorized provider access. Confirm the size and terms of the selected datasets and provider before running them.

```powershell
uv venv --python 3.13 research/dictionary-discovery/.venv
$domainPython = 'research/dictionary-discovery/.venv/Scripts/python.exe'
uv pip install --python $domainPython -r domain_discovery/requirements.txt
& $domainPython -m domain_discovery acquire --workers 4
$env:CARGO_TARGET_DIR = "$HOME/.cache/cargo-target"
cargo build --locked --release --manifest-path domain_discovery/scanner/Cargo.toml
& $domainPython -m domain_discovery build
& $domainPython -m domain_discovery screen --scanner "$env:CARGO_TARGET_DIR/release/dictionary-domain-scan.exe"
& $domainPython -m domain_discovery rank
& $domainPython -m domain_discovery queue research/dictionary-discovery/pairs.csv --mode pairs --limit 2000
& $domainPython -m domain_discovery verify --provider cloudflare --env-file .env --queue research/dictionary-discovery/pairs.csv --limit 2000
& $domainPython -m domain_discovery rank
& $domainPython -m domain_discovery export
& $domainPython -m domain_discovery summary
& $domainPython -m domain_discovery benchmark
& $domainPython -m domain_discovery report
& $domainPython -m pytest -q domain_discovery/tests
```

The native scanner is optional. The CLI uses Python streaming for compound suffixes and when the binary is absent. If Windows lacks the MSVC linker, build the scanner in an existing Ubuntu WSL distribution and pass its Linux executable path to `screen` or `run-local`.

```powershell
wsl.exe -d Ubuntu -- bash -lc 'CARGO_TARGET_DIR=$HOME/.cache/cargo-target cargo build --locked --release --manifest-path domain_discovery/scanner/Cargo.toml'
$scanner = wsl.exe -d Ubuntu -- bash -lc 'echo $HOME/.cache/cargo-target/release/dictionary-domain-scan'
& $domainPython -m domain_discovery screen --engine wsl --scanner $scanner
& $domainPython -m domain_discovery benchmark --wsl-scanner $scanner
```

`run-local` runs the build, screen, rank, export and summary stages over existing inputs. Use `stage` after an initial ranking to prepare the wide export while registrar checks run. A subsequent `rank` and `export` rescans the labels affected by live checks, including both extensions. The full inventory CSVs can consume tens of gigabytes. `export --only top_25 dual_extension_available` writes the two shortlists. `--work`, `--config` and `--sources` are global options that precede the command.

## Data updates and filtering

- `acquire` fetches public sources in `sources.json`. Select source IDs to update only those artifacts and pass `--force` to refresh existing downloads. Change dated URLs and matching snapshot dates together in a copied source catalog. Acquisition receipts persist the source hash, bytes, date and transfer outcome. Interrupted downloads resume when the source supports byte ranges and supplies an entity tag.
- `import czds_com <path-to-com.zone.gz> --snapshot YYYY-MM-DD` stages an approved daily `.com` zone file. `import registry_ai_zone`, `import activedns_com` and `import activedns_ai` accept the corresponding files. Supply `--sha256` when you have a publisher checksum. Keep the terms attached to each input when sharing outputs.
- `config.toml` defines extensions, prefixes, suffixes, word length bounds, concurrency, memory and scoring weights. The optional `maximum_word_length` applies to normalized base words before suffix expansion. A name with a label longer than 63 bytes remains in the master inventory with `INVALID` status. Other label constraints and exact collisions are also accounted for. `candidate_derivations` retains the link from each deduplicated label to all input words and affixes. `dictionary_entries` retains original spelling, source, definition and frequency evidence.
- Dictionary entries and bulk scan matches are cached by input fingerprint. Updating a source reuses unchanged lexical inputs and cached verification. A change to the generated label set triggers a new complete bulk comparison against each input. A zone-only update reuses the lexical build and previous checks. Weight-only changes require `rank` and `export`.

## Verification providers

Run `python -m domain_discovery providers` for the complete offline list, batch sizes, runtimes, upstreams and credential **names**. See the [bulk manifest](../docs/bulk-providers.json) and [provider catalog](../docs/providers/) for adapter access and restrictions. The CLI exposes exact checks only. Suggestions, resale searches and purchase tools belong to [Domain Suite MCP](../README.md).

| Provider | Operational requirements |
| --- | --- |
| `cloudflare` | [Registrar Domains Read](https://developers.cloudflare.com/api/registrar/registrations/methods/check/), `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`. Up to 20 names. |
| `porkbun` | [API v3 bulk check](https://porkbun.com/api/json/v3/spec), `PORKBUN_API_KEY`, `PORKBUN_SECRET_API_KEY`. Up to 25 names. The checkpoint caps use at 200 names per minute and 1,000 per three hours. Sandbox answers cannot confirm live availability. |
| `rdap` | Run `python -m domain_discovery acquire iana_rdap` first. Uses the [longest matching suffix](https://www.rfc-editor.org/rfc/rfc9224.html#section-4) in IANA's HTTPS bootstrap. Check each registry's terms. Local caps include [100 daily for .ie](https://www.weare.ie/wp-content/uploads/2023/12/WHOIS-Services-Policy-2023.pdf) and [50 per 30 minutes for .is](https://www.isnic.is/en/api/rdap). |
| `dns` | Cloudflare DNS over HTTPS NS lookup. One name per request. |
| All manifest IDs | Build from the project lockfile. Python passes the selected adapter its declared environment variables and a canonical batch on standard input. For example, `vercel` has a public search operation and `namecheap` requires API access and an allowlisted IPv4 address. EPP is for authorized production registrars only. |

Choosing `--provider` opts the CLI into that one provider. Server enablement settings are separate. The CLI reads the process environment and optionally `--env-file .env`, with process variables taking precedence. Providers marked metered also require `--allow-metered`, which can consume paid credits. No automatic retries are made for those providers. Check the account's terms before authorizing access. The CLI cannot measure spend or see other applications' traffic.

These example commands send test names to the selected providers. Run them only with permission. For `rank`, `compare` and exports, first build and screen an inventory.

```sh
python -m domain_discovery verify --provider vercel --limit 2 example.com example.net
python -m domain_discovery verify --provider namecheap --env-file .env --limit 2 example.com example.net
python -m domain_discovery rank
python -m domain_discovery compare example.com example.net
python -m domain_discovery export --only registrar_quotes verification_results
```

### Queues, budgets and recovery

- `--queue` takes a CSV with a `domain` column or one name per line. Prefer this over positional arguments for sensitive names to keep them out of shell histories and process listings. Queries disclose each name to the selected service and its upstreams. SQLite, DuckDB, queues, reports and exports contain names and evidence. Restrict local access and keep these files private.
- `verify` normalizes IDNs using [UTS #46](https://pypi.org/project/idna/), removes one root dot, and checks each candidate against [tldextract's bundled public suffix snapshot](https://pypi.org/project/tldextract/). It skips invalid names, subdomains and canonical duplicates before making requests. Suffix list snapshots may differ between Node and Python.
- Queue modes `pairs`, `research`, `science`, `technology`, `infrastructure` and `compare` use the configured `.com` and `.ai` pair. Use `best` or `single` for other suffixes. `--priority-file` expands normalized terms through the configured affixes. `rdap`, `dns` and `premium` focus on ambiguous results, observations and unpriced premium names respectively.
- `--limit` bounds submitted domain slots including retries. The CLI counts in-flight and interrupted requests against declared rolling windows in the same checkpoint. For adapters that can send multiple requests per batch, the manifest gives conservative per-batch or per-domain request counts. Use smaller limits on shared accounts and IPs. Set `batch_size`, `interval_seconds` and `concurrency` in a `[verification.<id>]` section of a copied `config.toml`. The defaults for additional providers are one worker, the adapter's batch size and five seconds between batches, subject to provider overrides and limits.
- `verification.sqlite` retains per-provider leases, cooldowns, request counts and normalized observations. Re-run the same command after interruption to skip usable cached results and retry failures or omissions. Transient errors may retry twice within budget. Long waits stop the run and persist the retry window. Use `--recheck-available` to repeat affirmative checks. `rank` rebuilds the snapshot using `cache_hours` (24 by default). Re-run it before comparison or export. This is a research snapshot. Check availability again before acting.

### Evidence and price comparisons

Candidate scores, coverage counts and default evidence exports include only valid labels and extensions in the current inventory. A resolved authoritative status must match a fresh registry or RDAP observation without conflicting evidence. The checkpoint retains previous and ad hoc checks. `compare` can look up any fresh observation in the snapshot, including names outside the inventory.

`CONFIRMED_AVAILABLE` and `PREMIUM_AVAILABLE` require fresh affirmative registry evidence. An exact registration or published registry delegation can support `REGISTERED`. `RESERVED`, `RESTRICTED` and `UNSUPPORTED` distinguish policy, registry and provider limits. A missing zone entry or RDAP 404 can support `POTENTIALLY_AVAILABLE`. DNS absence and indexed suggestions cannot confirm availability. Ambiguous unavailability and contradictory checks yield `UNKNOWN`. A failed transport or malformed response without stronger evidence yields `VERIFICATION_FAILED`.

`verification_results.csv` records the selected observations per provider, including failures, timestamps, upstream, evidence type, reason and available quote details. `registrar_quotes.csv` preserves affirmative responses even when a provider supplied no price. Only exact offers with a known total and matching currency, unit and minimum term compete for a preferred quote. Estimates stay labeled by the `exact` field. Conflicting evidence and incomparable offers have no winner. Only major-unit USD prices affect cost scores. Other offers retain their original currency.

[Cloudflare](https://developers.cloudflare.com/api/registrar/registrations/methods/check/) prices years after the first at the annual renewal rate. [Porkbun](https://kb.porkbun.com/article/322-why-does-registering-a-domain-for-10-years-cost-a-different-amount-than-renewing-it) charges registration prices for the full term and uses regular registration rates after a first-year promotion. Missing rates or billing terms stay unknown.

## Queries and exports

```powershell
& $domainPython -m domain_discovery query "SELECT domain, overall_score, registration_price_usd FROM all_candidates WHERE both_extensions_available ORDER BY overall_score DESC LIMIT 25"
& $domainPython -m domain_discovery export --format parquet --path research/dictionary-discovery/confirmed.parquet --sql "SELECT * FROM all_candidates WHERE availability_status IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE')"
& $domainPython -m domain_discovery export --format json --path research/dictionary-discovery/pairs.jsonl --sql "SELECT label, com_status, ai_status FROM pair_facts WHERE com_status='CONFIRMED_AVAILABLE' AND ai_status='CONFIRMED_AVAILABLE'"
```

CSV writes SQL `NULL` as `UNKNOWN`. JSON Lines and Parquet use native nulls. CSV definitions are capped at 300 characters and scores display two decimal places. Full source glosses and citations are in `dictionary_entries`, `words` and `dataset_sources.csv`. `top_25.csv` contains one best-scoring row per label. The other top files contain ranked domain rows.

The score is the weighted mean of individually retained 0–100 components. Missing component values contribute a neutral 50. Technology and industry fit use lexical tags and stem patterns. Pronounceability uses CMU coverage and letter statistics. A term’s exact normalized hit in the US trademark snapshot or listed-company data is a preliminary conflict flag. The snapshot and match method have limited jurisdiction and scope.
