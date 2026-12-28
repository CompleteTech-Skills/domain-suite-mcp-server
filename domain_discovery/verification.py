"""Read-only registrar and RDAP verification with durable, per-request checkpoints."""

from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from itertools import islice
import math
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import time
from urllib.parse import urlsplit

import httpx
import psutil

from .bulk import BRIDGED, MAX_BATCH, NATIVE, PROVIDERS, canonical_domain, ensure_bridge, request_batch
from .inputs import USER_AGENT, now, read_json, retry_delay


RESERVED = {"example.com", "example.net", "example.org"}
CONFIRMED = {"CONFIRMED_AVAILABLE", "PREMIUM_AVAILABLE"}
RDAP_LIMITS = {"ie": (100, 86400), "is": (50, 1800)}
EXTRA_FIELDS = {
    "upstream": "TEXT", "evidence": "TEXT", "total_initial_cost": "REAL", "transfer_price": "REAL",
    "mandatory_fees": "REAL", "fees_included": "INTEGER", "promotion": "TEXT", "units": "TEXT",
    "reported_amount": "REAL", "renewal_term_price": "REAL", "exact": "INTEGER",
    "provider_status": "TEXT", "seller": "TEXT",
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
    request_id INTEGER PRIMARY KEY, provider TEXT NOT NULL, started_at TEXT NOT NULL,
    domains_count INTEGER NOT NULL, finished_at TEXT, http_status INTEGER, outcome TEXT, elapsed_seconds REAL
);
CREATE INDEX IF NOT EXISTS request_budget ON requests(provider, started_at);
CREATE TABLE IF NOT EXISTS checks (
    request_id INTEGER NOT NULL, provider TEXT NOT NULL, domain TEXT NOT NULL, checked_at TEXT NOT NULL,
    status TEXT NOT NULL, detail TEXT NOT NULL, registration_price REAL, renewal_price REAL,
    currency TEXT, minimum_years INTEGER, premium INTEGER, PRIMARY KEY (request_id, domain)
);
CREATE INDEX IF NOT EXISTS checks_lookup ON checks(provider, domain, checked_at);
CREATE TABLE IF NOT EXISTS provider_limits (provider TEXT PRIMARY KEY, blocked_until TEXT NOT NULL, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS running (provider TEXT PRIMARY KEY, pid INTEGER NOT NULL, started REAL NOT NULL);
"""


@dataclass(frozen=True)
class Check:
    status: str
    detail: str
    registration_price: float | None = None
    renewal_price: float | None = None
    currency: str | None = None
    minimum_years: int | None = None
    premium: bool | None = None
    upstream: str | None = None
    evidence: str | None = None
    total_initial_cost: float | None = None
    transfer_price: float | None = None
    mandatory_fees: float | None = None
    fees_included: bool | None = None
    promotion: str | None = None
    units: str | None = None
    reported_amount: float | None = None
    renewal_term_price: float | None = None
    exact: bool | None = None
    provider_status: str | None = None
    seller: str | None = None
    checked_at: str | None = None


@dataclass(frozen=True)
class Reply:
    records: dict[str, Check]
    outcome: str
    http_status: int | None = None
    delay: float = 0
    stop: bool = False
    retry: bool = False
    retry_domains: tuple[str, ...] = ()


def utc_after(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat(timespec="seconds").replace("+00:00", "Z")


def open_cache(path):
    connection = sqlite3.connect(str(path), timeout=30)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.executescript(SCHEMA)
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = {row[1] for row in connection.execute("PRAGMA table_info(checks)")}
        for field, sql_type in EXTRA_FIELDS.items():
            if field not in existing:
                connection.execute(f"ALTER TABLE checks ADD COLUMN {field} {sql_type}")
        if "evidence" not in existing:
            for provider, spec in NATIVE.items():
                connection.execute("UPDATE checks SET upstream=?, evidence=? WHERE provider=?",
                                   (spec["upstream"], spec["evidence"], provider))
    return connection


def credentials(path):
    values = {}
    if path is not None:
        for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
            if line.lstrip().startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            values[key.strip()] = value
    values.update(os.environ)
    return values


def number(value):
    if isinstance(value, str):
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value.strip()):
            return None
    elif type(value) not in {float, int}:
        return None
    try:
        amount = float(value)
        return amount if 0 <= amount <= 2**53 - 1 else None
    except (TypeError, ValueError, OverflowError):
        return None


def currency(value):
    return value if isinstance(value, str) and value != "UNKNOWN" and re.fullmatch("[A-Z]{3,8}", value) else None


def price_unit(value):
    if isinstance(value, str) and re.fullmatch("major|minor|year|per [0-9]+ months|registry wholesale", value):
        return value
    return None


def years(value):
    return value if type(value) is int and 1 <= value <= 100 else None


def initial_total(price, term, additional_year):
    if term == 1:
        return price
    if price is None or term is None or additional_year is None:
        return None
    return float(Decimal(str(price)) + (term - 1) * Decimal(str(additional_year)))


def cloudflare_check(entry, domain):
    reason = entry.get("reason")
    if entry.get("registrable") is True:
        if reason:
            return Check("VERIFICATION_FAILED", "Contradictory Cloudflare response")
        price = entry["pricing"] if isinstance(entry.get("pricing"), dict) else {}
        registration, renewal = number(price.get("registration_cost")), number(price.get("renewal_cost"))
        term = {"com": 1, "io": 1, "uk": 1, "ca": 1, "us": 1, "ai": 2}.get(domain.partition(".")[2])
        tier = entry.get("tier")
        premium = {"standard": False, "premium": True}.get(tier)
        status = "PREMIUM_AVAILABLE" if premium else "CONFIRMED_AVAILABLE"
        return Check(status, "Registry-backed Cloudflare domain-check", registration, renewal,
                     currency(price.get("currency")), term, premium,
                     total_initial_cost=initial_total(registration, term, renewal), units="major", exact=True)
    if entry.get("registrable") is not False:
        return Check("VERIFICATION_FAILED", "Unexpected registrar response")
    details = {
        "domain_unavailable": ("UNAVAILABLE", "Registry check says unavailable; reason not distinguished"),
        "domain_reserved": ("RESERVED", "Registrar identified a reserved domain"),
        "domain_premium": ("INCONCLUSIVE", "Premium tier blocked by registrar; availability unconfirmed"),
        "extension_not_supported": ("UNSUPPORTED", "Registrar does not support the extension"),
        "extension_not_supported_via_api": ("UNSUPPORTED", "Registrar API does not support the extension"),
        "extension_disallows_registration": ("RESTRICTED", "Registry has frozen registrations for the extension"),
    }
    status, detail = details.get(reason, ("INCONCLUSIVE", "Registrar returned an unclassified result"))
    return Check(status, detail, premium=True if reason == "domain_premium" else None)


def porkbun_check(entry, domain):
    note = str(entry.get("note", "")).lower()
    if entry.get("inYourAccount") is True or entry.get("aftermarketSearch") or "this domain is registered" in note:
        if entry.get("avail") != "no":
            return Check("VERIFICATION_FAILED", "Contradictory Porkbun response")
        return Check("REGISTERED", "Porkbun explicitly identified a registered name")
    if "domain is reserved" in note or "reserved by the registry" in note:
        if entry.get("avail") == "yes":
            return Check("VERIFICATION_FAILED", "Contradictory Porkbun response")
        return Check("RESERVED", "Porkbun explicitly identified a reserved name")
    if entry.get("avail") == "yes" and entry.get("type", "registration") == "registration":
        premium = {"yes": True, "no": False}.get(entry.get("premium"))
        additional = entry.get("additional") or {}
        renewal, transfer = additional.get("renewal") or {}, additional.get("transfer") or {}
        registration = number(entry.get("price"))
        term = years(entry.get("minDuration"))
        regular = number(entry.get("regularPrice"))
        later = {"yes": regular, "no": registration}.get(entry.get("firstYearPromo"))
        promo = "first-year" if entry.get("firstYearPromo") == "yes" else None
        if not promo and registration is not None and regular is not None and registration < regular:
            promo = "registration sale"
        return Check("PREMIUM_AVAILABLE" if premium else "CONFIRMED_AVAILABLE", "Exact Porkbun registry availability quote",
                     registration, number(renewal.get("price")), "USD", term, premium,
                     total_initial_cost=initial_total(registration, term, later), transfer_price=number(transfer.get("price")),
                     promotion=promo, fees_included=True, units="major", exact=True)
    if entry.get("avail") == "no":
        return Check("UNAVAILABLE", "Unavailable at Porkbun; reason not distinguished")
    return Check("VERIFICATION_FAILED", "Porkbun returned no usable registration check")


def rdap_check(response, payload, domain):
    structured_negative = payload.get("errorCode") == 404
    empty_rdap_negative = not response.content and response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() == "application/rdap+json"
    if response.status_code == 404 and (structured_negative or empty_rdap_negative):
        return Check("RDAP_NOT_FOUND", "Registry RDAP has no matching registration object")
    name = payload.get("ldhName") or ""
    if (response.status_code == 200 and payload.get("objectClassName") == "domain"
            and not payload.get("errorCode") and canonical_domain(name) == domain):
        return Check("REGISTERED", "Exact domain object at the registry RDAP service")
    return Check("VERIFICATION_FAILED", "Missing matching registry RDAP object or recognized negative response")


def dns_check(payload, domain):
    if payload.get("Status") == 3:
        return Check("DNS_NEGATIVE", "DNS returned NXDOMAIN; registration status remains unresolved")
    if payload.get("Status") != 0:
        return Check("VERIFICATION_FAILED", "DNS response was inconclusive")
    if any(answer.get("name", "").lower().rstrip(".") == domain and answer.get("type") == 2
           for answer in payload.get("Answer", [])):
        return Check("DELEGATION_OBSERVED", "Exact NS record observed through the configured resolver")
    return Check("DNS_NEGATIVE", "DNS returned no NS answer; registration status remains unresolved")


def fault(batch, detail, code=None, delay=0, stop=False, retry=False):
    return Reply({domain: Check("VERIFICATION_FAILED", detail) for domain in batch}, detail, code, delay, stop, retry)


def registry_urls(work):
    bootstrap = read_json(work / "inputs" / "iana-rdap.json", {})
    services = {}
    for extensions, urls in bootstrap.get("services", []):
        for url in urls:
            parts = urlsplit(url)
            if (parts.scheme == "https" and parts.hostname and parts.username is None
                    and not parts.query and not parts.fragment):
                services.update({extension.lower(): url.rstrip("/") for extension in extensions})
                break
    return services


def match_checks(domains, responses, parse):
    """Match by canonical name. An ambiguous or malformed row cannot poison siblings."""
    records = {}
    requested = set(domains)
    for raw_name, entry in responses:
        name = canonical_domain(raw_name)
        if name not in requested:
            continue
        if name in records:
            records[name] = Check("VERIFICATION_FAILED", "Duplicate domain in provider response")
            continue
        try:
            records[name] = entry if isinstance(entry, Check) else parse(entry, name)
        except (ValueError, TypeError, AttributeError, KeyError, OverflowError):
            records[name] = Check("VERIFICATION_FAILED", "Malformed result for requested name")
    for name in domains:
        records.setdefault(name, Check("VERIFICATION_FAILED", "Provider batch omitted the name"))
    return records


def bridge_check(provider, row):
    """Admit fresh affirmative registry evidence and exact provider-bound quotes only."""
    signal = row["signal"]
    if signal["source"] != provider:
        return Check("VERIFICATION_FAILED", "Wrong source for registry check")
    checked = datetime.fromisoformat(signal["checkedAt"])
    if checked.tzinfo is None:
        return Check("VERIFICATION_FAILED", "Missing timezone in provider timestamp")
    checked = checked.astimezone(timezone.utc)
    if not 0 <= (datetime.now(timezone.utc) - checked).total_seconds() < 60:
        return Check("VERIFICATION_FAILED", "Stale provider response")
    evidence = signal.get("evidence")
    upstream = signal.get("upstream")
    if not isinstance(upstream, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", upstream):
        upstream = BRIDGED[provider]["upstream"]
    metadata = {
        "upstream": upstream,
        "evidence": evidence if evidence in {"registry", "rdap", "whois", "dns", "indexed", "registrar"} else "unknown",
        "checked_at": checked.isoformat(timespec="seconds").replace("+00:00", "Z"),
    }
    status = signal["status"]
    if status not in {"available", "premium", "registered", "reserved", "restricted",
                      "unavailable", "unknown", "unsupported", "failed"}:
        return Check("VERIFICATION_FAILED", "Invalid provider status", **metadata)
    metadata["provider_status"] = status
    if status == "failed":
        detail = {"Batch omitted this name": "Provider batch omitted the name",
                  "Duplicate batch result": "Duplicate domain in provider response"}.get(signal.get("note"))
        return Check("VERIFICATION_FAILED", detail or "Upstream check failed", **metadata)
    if status == "unsupported":
        return Check("UNSUPPORTED", "Provider does not support this name", **metadata)

    quote = row.get("quote")
    if isinstance(quote, dict) and quote.get("registrar") == provider and quote.get("checkedAt") == signal["checkedAt"]:
        seller, promotion = quote.get("seller"), quote.get("promotion")
        metadata.update(
            registration_price=number(quote.get("registrationCost")), renewal_price=number(quote.get("renewalCost")),
            currency=currency(quote.get("currency")), minimum_years=years(quote.get("minimumRegistrationYears")),
            total_initial_cost=number(quote.get("totalInitialCost")), transfer_price=number(quote.get("transferCost")),
            mandatory_fees=number(quote.get("mandatoryFees")), renewal_term_price=number(quote.get("renewalTermCost")),
            fees_included=quote.get("feesIncluded") if isinstance(quote.get("feesIncluded"), bool) else None,
            premium=quote.get("premium") if isinstance(quote.get("premium"), bool) else None,
            reported_amount=number(quote.get("reportedAmount")),
            exact=quote.get("exact") is True and quote.get("available") is not False,
            promotion=promotion if isinstance(promotion, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 :%+.-]{0,95}", promotion) else None,
            seller=seller if isinstance(seller, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}", seller) else None,
            units=price_unit(quote.get("unit")),
        )
    if status == "premium":
        metadata["premium"] = True
    if status in {"available", "premium"} and evidence == "registry" and signal.get("available") is True:
        return Check("PREMIUM_AVAILABLE" if metadata.get("premium") else "CONFIRMED_AVAILABLE",
                     "Fresh affirmative registry check", **metadata)
    if (status in {"registered", "reserved", "restricted", "unavailable"} and signal.get("available") is False
            and evidence in {"registry", "registrar", "whois", "rdap"}):
        return Check(status.upper(), f"Provider reported {status}", **metadata)
    return Check("INCONCLUSIVE", "No definitive registry response", **metadata)


def bridge_reply(provider, domains, env, allow_metered):
    try:
        payload = request_batch(provider, domains, env, allow_metered)
    except subprocess.TimeoutExpired:
        return fault(domains, "Read-only bridge timed out", retry=True, delay=2)
    except (ValueError, OSError):
        return fault(domains, "Read-only bridge failed", stop=True)
    code = payload.get("httpStatus")
    code = code if type(code) is int and 100 <= code < 600 else None
    delay = number(payload.get("retryAfter")) or (60 if code == 429 else 0)
    transient = payload.get("retryable") is True or code in {408, 429, 500, 502, 503, 504}
    rows = payload.get("results")
    if not isinstance(rows, list) or not rows:
        return fault(domains, "Upstream check failed", code, delay or (2 if transient else 0),
                     stop=not transient, retry=transient)
    records = match_checks(domains, ((row.get("domain"), row) for row in rows if isinstance(row, dict)),
                           lambda row, name: bridge_check(provider, row))
    failed = tuple(domain for domain, check in records.items() if check.status == "VERIFICATION_FAILED")
    return Reply(records, "response", code, delay, stop=code in {401, 403},
                 retry=bool(failed) and transient, retry_domains=failed)


def fetch_checks(client, provider, domains, env, rdap, allow_metered=False):
    if not 1 <= len(domains) <= MAX_BATCH.get(provider, 0) or any(canonical_domain(d) != d for d in domains):
        return fault(domains, "Invalid batch", stop=True)
    if provider in BRIDGED:
        return bridge_reply(provider, domains, env, allow_metered)
    domain = domains[0]
    try:
        if provider == "cloudflare":
            if not re.fullmatch("[a-zA-Z0-9_-]{1,32}", env["CLOUDFLARE_ACCOUNT_ID"]):
                return fault(domains, "Invalid Cloudflare account identifier", stop=True)
            response = client.post(f"https://api.cloudflare.com/client/v4/accounts/{env['CLOUDFLARE_ACCOUNT_ID']}/registrar/domain-check",
                                   json={"domains": domains}, headers={"Authorization": "Bearer " + env["CLOUDFLARE_API_TOKEN"]})
        elif provider == "porkbun":
            response = client.post("https://api.porkbun.com/api/json/v3/domain/checkDomain", json={
                "apikey": env["PORKBUN_API_KEY"], "secretapikey": env["PORKBUN_SECRET_API_KEY"], "domains": domains})
        elif provider == "rdap":
            # RFC 9224 §4 requires the longest matching sequence of labels.
            labels = domain.split(".")
            endpoint = next((rdap[suffix] for i in range(len(labels))
                             if (suffix := ".".join(labels[i:])) in rdap), None)
            if endpoint is None:
                return Reply({domain: Check("UNSUPPORTED", "No secure service in the IANA bootstrap")}, "unsupported")
            response = client.get(f"{endpoint}/domain/{domain}", headers={"Accept": "application/rdap+json"})
        elif provider == "dns":
            response = client.get("https://cloudflare-dns.com/dns-query", params={"name": domain, "type": "NS"},
                                  headers={"Accept": "application/dns-json"})
        else:
            return fault(domains, "Unknown provider", stop=True)
    except (httpx.NetworkError, httpx.RemoteProtocolError, httpx.TimeoutException):
        return fault(domains, "Transport failed", delay=2, retry=True)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError):
        return fault(domains, "Invalid provider request", stop=True)
    code = response.status_code
    try:
        payload = response.json()
        if not isinstance(payload, dict):
            payload = {}
    except ValueError:
        payload = {}
    if code == 429 or payload.get("status") == "RATE_LIMIT_EXCEEDED" or payload.get("code") == "RATE_LIMIT_EXCEEDED":
        hint = max(number(payload.get(field)) or 0 for field in ("ttlRemaining", "retryAfter"))
        delay = max(hint, retry_delay(response.headers.get("Retry-After"), hint or 60))
        if payload.get("reason") == "SUSTAINED_BULK_CHECKING":
            return fault(domains, "Porkbun sustained scanning limit", code, max(delay, 300), stop=True)
        return fault(domains, "Provider rate limit", code, max(delay, 1), retry=True)
    if code in {401, 403}:
        return fault(domains, "Provider refused authorization or access", code, stop=True)
    if code in {408, 500, 502, 503, 504}:
        return fault(domains, "Transient provider error", code, retry_delay(response.headers.get("Retry-After"), 3), retry=True)
    if provider == "rdap":
        check = rdap_check(response, payload, domain)
        return Reply({domain: replace(check, upstream=urlsplit(endpoint).hostname)}, "response", code)
    if code != 200:
        return fault(domains, "Unexpected provider HTTP status", code, stop=code in {400, 404, 405})
    if provider == "dns":
        return Reply({domain: dns_check(payload, domain)}, "response", code)
    if provider == "cloudflare":
        if payload.get("success") is not True:
            return fault(domains, "Cloudflare did not return a successful batch", code, stop=True)
        result = payload.get("result")
        rows = result.get("domains") if isinstance(result, dict) else None
        if not isinstance(rows, list):
            return fault(domains, "Invalid registrar batch shape", code, stop=True)
        entries = ((row.get("name"), row) for row in rows if isinstance(row, dict))
        return Reply(match_checks(domains, entries, cloudflare_check), "response", code)
    if (payload.get("sandbox") or response.headers.get("X-Porkbun-Sandbox") == "true"
            or response.headers.get("X-Porkbun-Mock") == "true" or payload.get("status") != "SUCCESS"):
        return fault(domains, "Porkbun returned a sandbox or unsuccessful response", code, stop=True)
    answered, invalid, unresolved = payload.get("domains", {}), payload.get("invalid", []), payload.get("unresolved", [])
    if not isinstance(answered, dict) or not isinstance(invalid, list) or not isinstance(unresolved, list):
        return fault(domains, "Invalid registrar batch shape", code, stop=True)
    entries = list(answered.items())
    entries.extend((entry.get("domain"), Check("UNSUPPORTED", "Porkbun cannot check this name"))
                   for entry in invalid if isinstance(entry, dict))
    unresolved_check = Check("VERIFICATION_FAILED", "Registry did not answer")
    entries.extend((name, unresolved_check) for name in unresolved)
    records = match_checks(domains, entries, porkbun_check)
    retry = tuple(name for name, check in records.items() if check is unresolved_check)
    return Reply(records, "response", code, retry=bool(retry), retry_domains=retry)


def claim(connection, provider):
    owned = psutil.Process()
    connection.execute("BEGIN IMMEDIATE")
    try:
        prior = connection.execute("SELECT pid, started FROM running WHERE provider=?", (provider,)).fetchone()
        if prior:
            try:
                if abs(psutil.Process(prior[0]).create_time() - prior[1]) < 0.01:
                    raise RuntimeError(f"Another local {provider} verifier holds the checkpoint lease")
            except psutil.NoSuchProcess:
                pass
        connection.execute("INSERT OR REPLACE INTO running VALUES (?, ?, ?)", (provider, owned.pid, owned.create_time()))
        connection.commit()
    except BaseException:
        connection.rollback()
        raise


def save_reply(db, request, provider, reply, started):
    stamp = now()
    spec = PROVIDERS.get(provider, {})

    def records():
        for domain, result in reply.records.items():
            row = asdict(result)
            row.update(request_id=request, provider=provider, domain=domain,
                       checked_at=result.checked_at or stamp, upstream=result.upstream or spec.get("upstream", provider),
                       evidence=result.evidence or spec.get("evidence", "unknown"))
            yield row

    fields = ("request_id", "provider", "domain", *Check.__dataclass_fields__)
    with db:
        db.execute("UPDATE requests SET finished_at=?, http_status=?, outcome=?, elapsed_seconds=? WHERE request_id=?",
                   (stamp, reply.http_status, reply.outcome, round(time.monotonic() - started, 4), request))
        db.executemany(f"INSERT INTO checks ({','.join(fields)}) VALUES ({','.join(':'+f for f in fields)})", records())
        if reply.delay:
            # Round up rather than restarting a request early at a truncated second.
            seconds = min(reply.delay, 365 * 86400)
            db.execute("INSERT INTO provider_limits VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET "
                       "blocked_until=max(provider_limits.blocked_until, excluded.blocked_until), reason=excluded.reason",
                       (provider, utc_after(math.ceil(seconds) + 1), reply.outcome))


def fresh_targets(connection, provider, candidates, budget, cutoff, recheck):
    available_skip = "AND status NOT IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE')" if recheck else ""
    known = {row[0] for row in connection.execute(f"""SELECT DISTINCT c.domain FROM checks c
        WHERE provider=? AND checked_at>=? AND status <> 'VERIFICATION_FAILED' {available_skip}
        AND request_id = (SELECT max(l.request_id) FROM checks l WHERE l.provider=c.provider AND l.domain=c.domain
                          AND l.status <> 'VERIFICATION_FAILED')""", (provider, cutoff))}
    selected = set()
    for raw in candidates:
        domain = canonical_domain(raw)
        if domain is None or domain in known or domain in selected:
            continue
        selected.add(domain)
        yield domain
        if len(selected) >= budget:
            break


def run_verification(work, config, provider, candidates, limit, env_file=None, recheck=False, allow_metered=False):
    if limit <= 0:
        raise ValueError("Verification limit must be positive")
    if provider not in PROVIDERS:
        raise ValueError("Unknown verification provider")
    spec = PROVIDERS[provider]
    settings = {"interval_seconds": 5, "concurrency": 1, **config["verification"].get("defaults", {}),
                **config["verification"].get(provider, {})}
    size = int(settings.get("batch_size", MAX_BATCH[provider]))
    interval = float(settings["interval_seconds"])
    concurrency = int(settings["concurrency"])
    maximum_workers = min(8, spec.get("concurrency", 8))
    if (not 1 <= size <= MAX_BATCH[provider] or not 1 <= concurrency <= maximum_workers
            or not math.isfinite(interval) or interval <= 0):
        raise ValueError(f"Invalid verification settings for {provider}")
    interval = max(interval, spec.get("minIntervalMs", 0) / 1000)
    if provider == "porkbun":
        interval = max(interval, 60 / (200 // size))
    env = credentials(env_file)
    if not all(env.get(key, "").strip() for key in spec["credentials"]):
        raise ValueError(f"Missing {provider} credentials in the selected environment")
    if provider in BRIDGED:
        ensure_bridge(provider, allow_metered)
    rdap = registry_urls(work) if provider == "rdap" else {}
    if provider == "rdap" and not rdap:
        raise ValueError("Acquire the IANA RDAP bootstrap before registry verification")
    cache = open_cache(work / "verification.sqlite")
    claimed = False
    try:
        claim(cache, provider)
        claimed = True
        restriction = cache.execute("SELECT blocked_until, reason FROM provider_limits WHERE provider=?", (provider,)).fetchone()
        if restriction and restriction[0] > now():
            print(f"{provider}: paused until {restriction[0]} ({restriction[1]})", flush=True)
            return 0
        pending = fresh_targets(cache, provider, candidates, limit, utc_after(-3600 * config["cache_hours"]), recheck)
        return dispatch(cache, provider, pending, size, interval, concurrency, env, rdap, limit, allow_metered)
    finally:
        if claimed:
            with cache:
                cache.execute("DELETE FROM running WHERE provider=? AND pid=?", (provider, os.getpid()))
        cache.close()


def batch_capacity(cache, provider, requested):
    """Include retries, interrupted attempts and prior processes in each declared window."""
    spec = PROVIDERS[provider]
    # The checkpoint stores dispatches. A bridge dispatch can involve multiple
    # HTTP requests (MCP negotiation or a separate lookup per distinct label).
    per_domain = spec.get("requestsPerDomain", 0)
    per_batch = spec.get("requestsPerBatch", 0 if per_domain else 1)
    for rule in spec.get("rateLimits", []):
        window = math.ceil(rule["windowMs"] / 1000)
        requests, domains = cache.execute("SELECT count(*), coalesce(sum(domains_count),0) "
                                         "FROM requests WHERE provider=? AND started_at>=?",
                                         (provider, utc_after(-window))).fetchone()
        if rule["units"] == "domains":
            requested = min(requested, max(0, rule["limit"] - domains))
        else:
            remaining = rule["limit"] - (requests + 1) * per_batch - domains * per_domain
            if remaining < 0:
                return 0
            if per_domain:
                requested = min(requested, remaining // per_domain)
    return requested


def rdap_capacity(cache, domain):
    suffix = domain.rsplit(".", 1)[1]
    if suffix not in RDAP_LIMITS:
        return True
    limit, window = RDAP_LIMITS[suffix]
    # Unfinished requests have no stored name. Count those conservatively.
    used, = cache.execute("""SELECT count(*) FROM requests r LEFT JOIN checks c USING(request_id)
        WHERE r.provider='rdap' AND r.started_at>=? AND (c.domain LIKE ? OR c.domain IS NULL)""",
                          (utc_after(-window), f"%.{suffix}")).fetchone()
    return used < limit


def dispatch(cache, provider, pending, size, interval, concurrency, env, rdap, remaining, allow_metered):
    active = {}
    retries = []
    sent = finished = 0
    exhausted = stopped = False
    next_request = 0.0
    with httpx.Client(timeout=httpx.Timeout(16.0, connect=7.0), follow_redirects=False,
                      headers={"User-Agent": USER_AGENT}) as client, ThreadPoolExecutor(max_workers=concurrency) as executor:
        while active or (not stopped and (retries or not exhausted)):
            if not remaining:
                stopped = True
            if not stopped and (retries or not exhausted) and time.monotonic() >= next_request and len(active) < concurrency:
                capacity = batch_capacity(cache, provider, min(size, remaining))
                if not capacity:
                    print(f"{provider}: local comparison budget for this window has been reached", flush=True)
                    stopped = True
                    continue
                domains, attempt = retries.pop(0) if retries else (tuple(islice(pending, capacity)), 0)
                if attempt == 0 and len(domains) < capacity:
                    exhausted = True
                if len(domains) > capacity:
                    retries.insert(0, (domains[capacity:], attempt))
                    domains = domains[:capacity]
                if provider == "rdap" and domains and not rdap_capacity(cache, domains[0]):
                    print("rdap: registry query limit reached, skipping this check", flush=True)
                    continue
                if not domains:
                    exhausted = True
                else:
                    with cache:
                        request = cache.execute("INSERT INTO requests(provider, started_at, domains_count) VALUES (?,?,?)",
                                                (provider, now(), len(domains))).lastrowid
                    started = time.monotonic()
                    future = executor.submit(fetch_checks, client, provider, domains, env, rdap, allow_metered)
                    active[future] = (request, started, domains, attempt)
                    remaining -= len(domains)
                    next_request = started + interval
                    sent += 1
            if active:
                timeout = max(0.02, next_request - time.monotonic()) if len(active) < concurrency and not stopped and not exhausted else 0.25
                ready, _ = wait(active, timeout=min(timeout, 1.0), return_when=FIRST_COMPLETED)
                for future in ready:
                    request, started, domains, attempt = active.pop(future)
                    try:
                        reply = future.result()
                    except (KeyError, TypeError, AttributeError, ValueError):
                        reply = fault(domains, "Could not parse provider response")
                    save_reply(cache, request, provider, reply, started)
                    if reply.delay:
                        next_request = max(next_request, time.monotonic() + reply.delay)
                        stopped |= reply.delay > 30
                    if reply.retry and PROVIDERS[provider].get("metered"):
                        stopped = True
                    elif reply.retry:
                        if attempt == 2 and reply.http_status == 429:
                            stopped = True
                        elif attempt < 2 and not stopped:
                            retries.append((reply.retry_domains or domains, attempt + 1))
                            next_request = max(next_request, time.monotonic() + max(reply.delay, 2 ** attempt))
                    stopped |= reply.stop
                    finished += len(domains)
                    if sent <= 3 or request % 25 == 0 or reply.stop or reply.retry:
                        print(f"{provider}: {finished:,} responses across {sent:,} requests; {reply.outcome}", flush=True)
            elif not stopped and (retries or not exhausted):
                time.sleep(min(0.5, max(0.01, next_request - time.monotonic())))
    print(f"{provider}: finished {finished:,} domain responses across {sent:,} requests", flush=True)
    return finished
