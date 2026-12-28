"""Offline provider metadata and the one-way, read-only TypeScript batch bridge."""

import json
import os
from pathlib import Path
import shutil
import subprocess
from unicodedata import category

import idna
import tldextract

from .inputs import read_json


ROOT = Path(__file__).resolve().parents[1]
BRIDGE = ROOT / "build" / "cli-check.js"
PUBLIC_SUFFIX = tldextract.TLDExtract(suffix_list_urls=(), cache_dir=None)
NATIVE = {
    "cloudflare": {"batchSize": 20, "credentials": ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
                   "rateLimits": [{"units": "requests", "limit": 1200, "windowMs": 300_000}],
                   "upstream": "cloudflare", "evidence": "registry"},
    "porkbun": {"batchSize": 25, "credentials": ["PORKBUN_API_KEY", "PORKBUN_SECRET_API_KEY"],
                "rateLimits": [{"units": "domains", "limit": 200, "windowMs": 60_000},
                               {"units": "domains", "limit": 1000, "windowMs": 10_800_000}],
                "upstream": "porkbun", "evidence": "registry"},
    "rdap": {"batchSize": 1, "credentials": [], "upstream": "iana-rdap", "evidence": "rdap"},
    "dns": {"batchSize": 1, "credentials": [], "upstream": "cloudflare-dns", "evidence": "dns"},
}
# The generated manifest selects registered check operations only. Keep existing
# native providers usable without Node, even in a standalone copy of this CLI.
BRIDGED = {item["id"]: item for item in read_json(ROOT / "docs" / "bulk-providers.json", [])
           if item["id"] not in NATIVE}
PROVIDERS = NATIVE | BRIDGED
MAX_BATCH = {name: spec["batchSize"] for name, spec in PROVIDERS.items()}


def canonical_domain(raw):
    """Require exactly one registrable label under an ICANN public suffix."""
    if not isinstance(raw, str) or len(raw) > 1024:
        return None
    raw = raw.strip()
    # Match the TypeScript input character filter before UTS #46 could silently
    # remove, for example, a soft hyphen or zero-width space.
    if any(char not in ".-。．｡·\u200c\u200d" and category(char)[0] not in "LMN" for char in raw):
        return None
    try:
        domain = idna.encode(raw, uts46=True, std3_rules=True).decode("ascii").removesuffix(".")
    except (idna.IDNAError, UnicodeError):
        return None
    parts = PUBLIC_SUFFIX(domain)
    if not parts.domain or not parts.suffix or parts.subdomain:
        return None
    return domain


def ensure_bridge(provider, allow_metered):
    spec = BRIDGED[provider]
    node = shutil.which("node")
    if not node or not BRIDGE.is_file():
        raise ValueError("This provider requires Node 22+ and npm run build")
    if spec.get("metered") and not allow_metered:
        raise ValueError("Metered checks require --allow-metered")
    return node


def request_batch(provider, domains, env, allow_metered):
    spec = BRIDGED[provider]
    node = ensure_bridge(provider, allow_metered)
    # Do not inherit other providers' secrets, NODE_OPTIONS or a purchase mode.
    # Only the repository's compiled read operation can be selected.
    child_env = {key: env[key] for key in [*spec["credentials"], *spec.get("optional", [])] if env.get(key)}
    if os.name == "nt":
        child_env["SystemRoot"] = os.environ["SystemRoot"]
    body = {"provider": provider, "domains": domains, "allowMetered": allow_metered}
    result = subprocess.run([node, str(BRIDGE)], input=json.dumps(body), env=child_env, cwd=ROOT,
                            text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
    if result.returncode:
        raise ValueError("The read-only provider bridge failed")
    payload = json.loads(result.stdout)
    if not isinstance(payload, dict):
        raise ValueError("Invalid provider envelope")
    return payload
