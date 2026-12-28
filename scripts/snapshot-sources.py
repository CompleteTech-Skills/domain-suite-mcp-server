"""Rebuild the directory index. Run from the project root with Python 3.13 + curl.

  python scripts/snapshot-sources.py --refresh
  python scripts/snapshot-sources.py --scan-mcp        # optional independent full directory scan
  python scripts/snapshot-sources.py --reconcile       # offline, after catalog edits

Only directory metadata is retrieved. No provider, search tool, package or URL
from a returned record is visited. Do not count directory rows as reviewed APIs.
"""

import argparse
from collections import Counter, defaultdict
import csv
from datetime import datetime
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import parse_qs, unquote, urlencode, urlsplit
from zoneinfo import ZoneInfo


SOURCES = Path("docs/sources")
RECEIPTS = SOURCES / "directories.json"
QUEUE = SOURCES / "directory-queue.jsonl"
ICANN = "https://www.icann.org/en/contracted-parties/accredited-registrars/list-of-accredited-registrars"
REGISTRARS = "https://www.iana.org/assignments/registrar-ids"
ROOT = "https://www.iana.org/domains/root/db"
MCP = "https://registry.modelcontextprotocol.io/v0.1/servers"
QUERIES = (
    "domain registrar whois rdap namecheap gandi godaddy porkbun namesilo amazonroute53 "
    "route53 dynadot tld alibaba aliyun cloudflare sedo vercel ovh opensrs afternic "
    "hostinger namecheck namespin namefind brandable namecom regery spaceship "
    "expired domainsale auction instantdomain joker hover enom namebright "
    "dominio domaine domein alanadi yuming ドメイン домен 도메인"
).split()
# Broad triage, not a contract or eligibility test. Keep separate from the
# reviewed catalog, even when a familiar hostname or tool name occurs here.
HINTS = {
    "market": r"(?:auction|expir(?:ed|ing)|marketplace|backorder|aftermarket|drop(?:ped)?|for.sale|premium.domain|buy.now|buynow|listing)",
    "search": r"(?:availab|domain.{0,20}(?:search|check|pric|register|suggest|idea|free|buy|taken|cost|generat)|(?:find|check|buy|register|search|sell|price|generate).{0,22}domain|registrable|brandable|域名查询|ドメイン検索|dominios?|domeinen|домен)",
    "indirect": r"\b(?:rdap|whois)\b",
    "registrar": r"(?:namecheap|godaddy|porkbun|dynadot|gandi|namesilo|muumuu|registrar|route.?53|opensrs|afternic|enom|hostinger|regery|namebright)",
}
CONTEXT = r"domain|whois|rdap|registrar|tld|godaddy|namecheap|porkbun|gandi|namesilo|afternic|dynadot|namebright|opensrs|muumuu|regery|dominio|domein|ドメイン|домен|도메인|域名"


def download(url):
    # Use curl with normal certificate validation and no user config, cookies
    # or redirects to other protocols. Retry only transient errors with backoff.
    return subprocess.check_output([
        "curl", "--disable", "--compressed", "--fail", "--silent", "--show-error",
        "--proto", "=https", "--max-time", "45", "--retry", "2",
        "--retry-max-time", "90", "--max-filesize", "16000000", url,
    ])


def source(receipts, name, page, url):
    body = download(url)
    record = receipts[name] = {
        "page": page, "download": url, "sha256": sha256(body).hexdigest(),
        "bytes": len(body), "pagination": "single complete export",
    }
    if "csv" in url:
        data = list(csv.DictReader(io.StringIO(body.decode("utf-8-sig"))))
        record["rows"] = len(data)
    else:
        data = json.loads(body)
    return data, record


def host(url):
    """Use only the hostname, excluding user info, paths and query parameters."""
    try:
        value = urlsplit((url or "").strip()).hostname or ""
        return value.strip().removeprefix("www.").rstrip(".").lower()
    except ValueError:
        return ""


def registrars(receipts):
    icann, ic = source(receipts, "icann", ICANN + "?page=1", ICANN + "/csvdownload?page=1")
    iana, ir = source(receipts, "iana", REGISTRARS, REGISTRARS + "/registrar-ids-1.csv")
    ic["pagination"] = "page=1 links to complete unfiltered CSV, unique IANA Number counted independently"
    ir["byStatus"] = Counter(row["Status"] for row in iana)
    accepted = {int(row["ID"]) for row in iana if row["Status"] == "Accredited"}
    public = {int(row["IANA Number"]) for row in icann}
    sites = defaultdict(list)
    for row in icann:
        sites[host(row["Link"])].append(int(row["IANA Number"]))
    ic.update(
        uniqueIds=len(public), commonWithIanaAccredited=len(public & accepted),
        icannOnly=sorted(public - accepted), ianaAccreditedOnly=sorted(accepted - public),
        distinctWebHosts=len(sites.keys() - {""}), rowsWithoutWebHost=len(sites.get("", [])),
    )
    ir["distinctAccreditedRdapHosts"] = len({host(row["RDAP Base URL"]) for row in iana
                                            if row["Status"] == "Accredited"} - {""})
    for site, ids in sorted(sites.items()):
        yield {"source": "icann", "host": site or None, "ianaIds": sorted(ids)}
    for number in sorted(accepted - public):
        yield {"source": "iana", "ianaIds": [number]}


def registries(receipts):
    root, rz = source(receipts, "root", ROOT, "https://data.iana.org/TLD/v1/tlds.json")
    rdap, rd = source(receipts, "rdap", "https://www.iana.org/assignments/rdap-dns",
                      "https://data.iana.org/rdap/dns.json")
    rows = root["domains"]
    rz.update(generated=root["meta"]["generated"], rows=len(rows),
              byStatusAndType=Counter(f"{x['status']} {x['type']}" for x in rows))
    active = {x["name"] for x in rows if x["status"] == "active" and x["type"] != "special-use"}
    services = {tld for tlds, _ in rdap["services"] for tld in tlds}
    https = {tld for tlds, urls in rdap["services"] for tld in tlds
             if any(url.startswith("https://") for url in urls)}
    rd.update(publication=rdap["publication"], rows=len(rdap["services"]), distinctTlds=len(services),
              httpsTlds=len(https), activeWithHttps=len(active & https), activeWithoutRdap=len(active - services),
              httpOnly=sorted(services - https), outsideActive=sorted(services - active))
    grouped = defaultdict(list)
    for row in rows:
        tld = row["name"]
        if tld in active:
            status = "https" if tld in https else "http-only" if tld in services else "missing"
            key = (row["type"], host(row.get("registration_url")), status)
            grouped[key].append(tld)
    for (kind, site, status), tlds in sorted(grouped.items()):
        yield {"source": "root", "type": kind, "host": site or None, "rdap": status, "tlds": sorted(tlds)}


def mcp_record(server, hints):
    return {
        "source": "mcp", "name": server["name"], "version": server["version"], "hints": hints,
        "host": host(server.get("websiteUrl")) or None,
        "distribution": sorted({x["type"] for x in server.get("remotes", [])}
                               | {x["registryType"] for x in server.get("packages", [])}),
    }


def mcp_leads(receipts):
    stats = receipts["mcp"] = {
        "spec": "https://registry.modelcontextprotocol.io/openapi.yaml",
        "download": MCP, "parameters": {"version": "latest", "limit": 100},
        "pagination": "search by name substring, unchanged filters and metadata.nextCursor until absent",
        "record": MCP + "/{percent-encoded-name}/versions/{percent-encoded-version}",
        "queries": {},
    }
    seen, retained, dropped = set(), [], Counter()
    for search in QUERIES:
        params = {"search": search, **stats["parameters"]}
        pages = stats["queries"][search] = []
        cursors = set()
        while True:
            body = download(MCP + "?" + urlencode(params))
            data = json.loads(body)
            pages.append({"rows": len(data["servers"]), "sha256": sha256(body).hexdigest()})
            for row in data["servers"]:
                server = row["server"]
                name = server["name"]
                if name in seen:
                    continue
                seen.add(name)
                if row["_meta"]["io.modelcontextprotocol.registry/official"]["status"] != "active":
                    dropped["inactive"] += 1
                    continue
                text = " ".join([name, server.get("title", ""), server["description"]]).lower()
                hints = [key for key, rule in HINTS.items() if re.search(rule, text)]
                if not hints or not re.search(CONTEXT, text):
                    dropped["noKeywordMatch"] += 1
                    continue
                retained.append(mcp_record(server, hints))
            cursor = data["metadata"].get("nextCursor")
            if not cursor:
                break
            if cursor in cursors:
                raise ValueError("Repeated MCP cursor")
            pages[-1]["nextCursor"] = params["cursor"] = cursor
            cursors.add(cursor)
    total = sum(page["rows"] for pages in stats["queries"].values() for page in pages)
    stats.update(rows=total, distinctNames=len(seen), repeatedRows=total - len(seen), dropped=dropped,
                 retained=len(retained))
    yield from sorted(retained, key=lambda row: row["name"])


def scan_mcp(metadata, queue):
    """Second independent pass, without the Registry's name-only search.

    Keep rolling receipts per block, never archive server manifests. The API
    sorts by name with version=latest, so a repeat at a page boundary is visible.
    Re-run this mode to resume from the last completed block.
    """
    stats = metadata.setdefault("mcpScan", {
        "parameters": {"version": "latest", "limit": 100},
        "pagination": "No search parameter. Follow metadata.nextCursor. Each block hashes concatenated response bytes in page order.",
        "method": "Inspect active latest name, title and description without installing packages or using tools. Add domain search, sale and availability signals absent from the targeted queue. Exclude no service solely on the basis of the scan.",
        "started": datetime.now(ZoneInfo("America/New_York")).isoformat(timespec="seconds"),
        "blocks": [], "rows": 0, "active": 0, "matched": 0, "added": 0, "complete": False,
    })
    current = {row["name"] for row in queue if row["source"] == "mcp"}
    cursors = {block["nextCursor"] for block in stats["blocks"]}
    include = re.compile(
        r"(?:\bdomains?\b|registrar|\btlds?\b|godaddy|namecheap|porkbun|dynadot|namesilo|"
        r"insta(?:nt)?domain|afternic|muumuu|域名|ドメイン|도메인|نام دامنه|نطاقات|домен|"
        r"\bdominios?\b|domínios?|\bdomaine\b|domeinnaam|alan adı)"
    )
    operation = re.compile(
        r"availab|\b(?:buy|sale|sell|register|registration|registrar|search|check|buying|suggestions?|"
        r"generat\w+|find|auction\w*|premium|taken|prices?|pricing|aftermarket|expired|listings?)\b|"
        r"域名|ドメイン|도메인|домены|disponibi|domeinnaam|alan adı"
    )
    while not stats["complete"]:
        cursor = stats["blocks"][-1]["nextCursor"] if stats["blocks"] else None
        digest = sha256()
        pages = rows = 0
        for _ in range(50):
            params = dict(stats["parameters"])
            if cursor:
                params["cursor"] = cursor
            body = download(MCP + "?" + urlencode(params))
            digest.update(body)
            data = json.loads(body)
            rows += len(data["servers"])
            pages += 1
            for row in data["servers"]:
                if row["_meta"]["io.modelcontextprotocol.registry/official"]["status"] != "active":
                    continue
                stats["active"] += 1
                server = row["server"]
                name = server["name"]
                text = " ".join([name, server.get("title", ""), server["description"]]).lower()
                if not include.search(text) or not operation.search(text):
                    continue
                stats["matched"] += 1
                if name not in current:
                    queue.append(mcp_record(server, ["second-pass"]))
                    current.add(name)
                    stats["added"] += 1
            cursor = data["metadata"].get("nextCursor")
            if not cursor:
                stats["complete"] = True
                break
            if cursor in cursors:
                raise ValueError("Repeated MCP cursor")
            cursors.add(cursor)
        stats["blocks"].append({"pages": pages, "rows": rows, "sha256": digest.hexdigest(), "nextCursor": cursor})
        stats["rows"] += rows
        reconcile(metadata, queue)
        print(f"Directory rows processed: {stats['rows']}, additional hints: {stats['added']}", flush=True)


def refresh():
    metadata = {
        "checked": datetime.now(ZoneInfo("America/New_York")).date().isoformat(),
        "replay": ["python scripts/snapshot-sources.py --refresh", "python scripts/snapshot-sources.py --scan-mcp",
                   "python scripts/snapshot-sources.py --reconcile"],
        "queue": "docs/sources/directory-queue.jsonl",
        "method": [
            "Source hashes cover decompressed response bytes. Public directories change asynchronously.",
            "Join ICANN and IANA by numeric ID. Keep all ICANN records, including discrepancies. Only IANA-only IDs marked Accredited are added.",
            "Group current registrar IDs and active generic/country-code A-labels by advertised host for follow-up. Keep each ID and TLD. A shared host is not evidence of identical offers.",
            "Match active TLDs to bootstrap by exact A-label. HTTPS only. A bootstrap entry alone does not prove availability or permission to scan.",
            "For MCP deduplicate by qualified name, first latest result observed. Targeted searches use CONTEXT and HINTS. The independent scan uses name, title and description. Inspect publisher documentation before classifying a tool.",
            "catalogHints match advertised hosts to provider links, including documentation subdomains, explicit IANA aliases and MCP names. Review false positives. Never count hints as screened integrations.",
        ],
        "gaps": [
            "No inference about reseller eligibility, shared upstream or API availability from directory membership. Review unmatched hosts and every distinct offer.",
            "Search terms can miss publishers and languages. MCP metadata includes false positives, indirect evidence and wrappers. The full latest pass is a moving snapshot, not a transaction.",
            "An absent, HTTP-only or stale bootstrap record needs independent registry review. No endpoint probing performed.",
        ],
    }
    if RECEIPTS.exists():
        previous = json.loads(RECEIPTS.read_text(encoding="utf-8"))
        if "review" in previous:
            metadata["review"] = previous["review"]
    queue = [*registrars(metadata), *registries(metadata), *mcp_leads(metadata)]
    return metadata, queue


def reconcile(metadata, queue):
    # Never follow arbitrary publisher links. URLs here only aid catalog review.
    links = defaultdict(set)
    names = defaultdict(set)
    numbers = defaultdict(set)
    directories = {"github.com", "registry.modelcontextprotocol.io", "npmjs.com", "pypi.org",
                   "iana.org", "icann.org", "glama.ai", "apify.com"}
    for path in sorted(Path("docs/providers").glob("*.json")):
        for item in json.loads(path.read_text(encoding="utf-8")):
            for link in item["links"]:
                site = host(link)
                if site == "registry.modelcontextprotocol.io":
                    parts = urlsplit(link)
                    key = parse_qs(parts.query).get("search", [parts.path.split("/servers/")[-1].split("/versions/")[0]])[0]
                    names[unquote(key)].add(item["id"])
                for candidate in {site, re.sub(r"^(?:developer|developers|support|docs|api|help|kb|mcp)\.", "", site)}:
                    if candidate and candidate not in directories:
                        links[candidate].add(item["id"])
            for alias in item["aliases"]:
                names[alias].add(item["id"])
                if match := re.fullmatch(r"IANA (\d+)", alias):
                    numbers[int(match.group(1))].add(item["id"])
    counts = Counter()
    for row in queue:
        ids = links[row.get("host")] | names[row.get("name")]
        for number in row.get("ianaIds", []):
            ids.update(numbers[number])
        row.pop("catalogHints", None)
        if ids:
            row["catalogHints"] = sorted(ids)
            counts[row["source"]] += 1
    metadata["queueRows"] = Counter(row["source"] for row in queue)
    metadata["rowsWithCatalogHints"] = counts
    if "mcpScan" in metadata:
        metadata["mcpScan"]["pages"] = sum(block["pages"] for block in metadata["mcpScan"]["blocks"])
    lines = "".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n" for row in queue)
    metadata["queueSha256"] = sha256(lines.encode()).hexdigest()
    SOURCES.mkdir(parents=True, exist_ok=True)
    QUEUE.write_text(lines, encoding="utf-8", newline="\n")
    RECEIPTS.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--refresh", action="store_true", help="Fetch public directory metadata")
    mode.add_argument("--scan-mcp", action="store_true", help="Check the entire latest MCP Registry after refresh")
    mode.add_argument("--reconcile", action="store_true", help="Update local links without network access")
    options = parser.parse_args()
    if options.refresh:
        reconcile(*refresh())
    else:
        work = scan_mcp if options.scan_mcp else reconcile
        work(json.loads(RECEIPTS.read_text(encoding="utf-8")),
             [json.loads(line) for line in QUEUE.read_text(encoding="utf-8").splitlines()])
