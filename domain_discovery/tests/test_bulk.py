"""Offline checker contracts. All provider responses and access values are synthetic."""

from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import time

import httpx
import pytest

from domain_discovery import bulk, verification as verify
from domain_discovery.__main__ import main
from domain_discovery.model import get_config


FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "bulk.json").read_text(encoding="utf-8"))


def test_offline_idna_and_public_suffix_validation():
    assert bulk.canonical_domain("CAFÉ。co.uk.") == "xn--caf-dma.co.uk"
    assert bulk.canonical_domain("اختبار.السعودية") == "xn--mgbachtv.xn--mgberp4a5d4ar"
    assert bulk.canonical_domain("x" * 63 + ".com") == "x" * 63 + ".com"
    for raw in ("co.uk", "sub.sample.com", "bad..com", "sample.ai..", "x" * 64 + ".com",
                "https://sample.com", "sample.com:443", "x_.net", "xn--a.com", "-x.com", "127.0.0.1", "a.com\u00ad"):
        assert bulk.canonical_domain(raw) is None


@pytest.mark.parametrize("provider,total", [("cloudflare", 161), ("porkbun", 160)])
def test_cli_shared_native_contract(monkeypatch, tmp_path, capsys, provider, total):
    calls = []

    def respond(request):
        assert request.method == "POST"
        body = json.loads(request.content)
        assert body.pop("domains") == FIXTURE["domains"]
        if provider == "porkbun":
            assert request.url.host == "api.porkbun.com" and request.url.path.endswith("/domain/checkDomain")
            assert set(body) == {"apikey", "secretapikey"}
        else:
            assert request.url.host == "api.cloudflare.com" and request.url.path.endswith("/registrar/domain-check")
            assert not body and request.headers["Authorization"].startswith("Bearer ")
        calls.append(True)
        return httpx.Response(200, json=FIXTURE[provider])

    for key in bulk.NATIVE[provider]["credentials"]:
        monkeypatch.setenv(key, key.lower())
    factory = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kwargs: factory(transport=httpx.MockTransport(respond), **kwargs))
    args = ["--work", str(tmp_path), "verify", "--provider", provider, "--limit", "3",
            "sample.com.", "SAMPLE.COM", "bad..net", "sample.ai", "omitted.com", "overlimit.com"]
    assert main(args) == 0
    assert len(calls) == 1
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        assert db.execute("SELECT domain,status,total_initial_cost FROM checks ORDER BY domain").fetchall() == [
            ("omitted.com", "VERIFICATION_FAILED", None), ("sample.ai", "CONFIRMED_AVAILABLE", total),
            ("sample.com", "UNAVAILABLE", None)]
        assert db.execute("SELECT DISTINCT upstream,evidence FROM checks").fetchall() == [(provider, "registry")]
        assert db.execute("SELECT count(*) FROM running").fetchone() == (0,)
    assert "sample.ai" not in capsys.readouterr().out


def test_porkbun_partial_promotion_and_sandbox():
    for flag in ({"inYourAccount": True}, {"note": "domain is reserved"}):
        assert verify.porkbun_check({"avail": "yes", **flag}, "sample.com").status == "VERIFICATION_FAILED"
    domains = ("sample.ai", "second.com", "third.com")
    payload = {"status": "SUCCESS", "domains": {
        "sample.ai": {"avail": "yes", "price": "12.50", "minDuration": 2, "regularPrice": "20",
                      "firstYearPromo": "yes", "additional": {"renewal": {"price": "99"}}}},
        "invalid": [{"domain": "third.com"}], "unresolved": ["second.com"]}
    env = {key: key.lower() for key in bulk.NATIVE["porkbun"]["credentials"]}
    with httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json=payload))) as client:
        result = verify.fetch_checks(client, "porkbun", domains, env, {})
        assert result.records["sample.ai"].total_initial_cost == 32.5
        assert result.records["third.com"].status == "UNSUPPORTED"
        assert result.retry_domains == ("second.com",)
        payload["sandbox"] = True
        blocked = verify.fetch_checks(client, "porkbun", domains, env, {})
        assert blocked.stop and all(check.status == "VERIFICATION_FAILED" for check in blocked.records.values())


def test_cli_local_provider_metadata_without_network(monkeypatch, capsys):
    def unexpected(*args, **kwargs):
        pytest.fail("provider listing must be offline")

    monkeypatch.setattr(httpx.Client, "send", unexpected)
    monkeypatch.setattr(subprocess, "run", unexpected)
    assert main(["providers"]) == 0
    rows = json.loads(capsys.readouterr().out)
    assert {row["id"] for row in rows} == set(bulk.PROVIDERS)
    assert all(row["batchSize"] > 0 for row in rows)


@pytest.fixture
def bridge(monkeypatch):
    # The fake Node binary is intercepted before execution, even in Python-only installs.
    monkeypatch.setattr(bulk, "BRIDGE", Path(__file__).resolve())
    monkeypatch.setattr(bulk.shutil, "which", lambda cmd: "/mock/node")
    monkeypatch.setenv("DOMAIN_PURCHASE_MODE", "live")
    monkeypatch.setenv("NODE_OPTIONS", "ignored")
    monkeypatch.setattr(httpx.Client, "send", lambda *a, **kw: pytest.fail("unexpected network call"))
    calls = []

    def invoke(command, *, input, env, cwd, text, stdout, stderr, timeout):
        body = json.loads(input)
        assert command == ["/mock/node", str(bulk.BRIDGE)]
        assert cwd == bulk.ROOT and stderr == subprocess.DEVNULL and timeout <= 30
        assert set(body) == {"provider", "domains", "allowMetered"}
        provider = body["provider"]
        spec = bulk.BRIDGED[provider]
        assert set(env) <= {*spec["credentials"], *spec.get("optional", []), "SystemRoot"}
        assert all(env[key] == key.lower() for key in spec["credentials"])
        calls.append(body)
        rows = [observation(provider, name) for name in reversed(body["domains"])]
        return subprocess.CompletedProcess(command, 0, stdout=json.dumps({"results": rows}))

    monkeypatch.setattr(subprocess, "run", invoke)
    return calls


def observation(provider, domain, **changes):
    stamp = verify.now()
    signal = {"source": provider, "status": "available", "available": True, "evidence": "registry",
              "upstream": bulk.PROVIDERS[provider]["upstream"], "checkedAt": stamp,
              "note": "discard arbitrary response text", **changes}
    return {"domain": domain.upper() + ".", "signal": signal,
            "quote": {"registrar": provider, "registrationCost": 17, "renewalCost": 20,
                      "minimumRegistrationYears": 1, "totalInitialCost": 19, "currency": "EUR",
                      "mandatoryFees": 2, "feesIncluded": False, "unit": "major", "exact": True,
                      "checkedAt": stamp, "available": True}}


@pytest.mark.parametrize("provider", sorted(bulk.BRIDGED))
def test_every_manifest_provider_through_cli(provider, tmp_path, monkeypatch, bridge):
    spec = bulk.BRIDGED[provider]
    for key in spec["credentials"]:
        monkeypatch.setenv(key, key.lower())
    names = ["first.nz", "second.nz"][:spec["batchSize"]]
    args = ["--work", str(tmp_path), "verify", "--provider", provider, "--limit", str(len(names)), *names]
    if spec.get("metered"):
        with pytest.raises(ValueError, match="allow-metered"):
            main(args)
        assert not bridge
        args.insert(3, "--allow-metered")
    assert main(args) == 0
    assert main(args) == 0
    assert bridge == [{"provider": provider, "domains": names, "allowMetered": bool(spec.get("metered"))}]
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        assert db.execute("SELECT provider,upstream,domain,status,currency,registration_price,total_initial_cost,"
                          "mandatory_fees FROM checks ORDER BY domain").fetchall() == [
            (provider, spec["upstream"], name, "CONFIRMED_AVAILABLE", "EUR", 17, 19, 2) for name in names]


@pytest.fixture
def simulated_provider(monkeypatch):
    name = "fixture"
    spec = {"id": name, "upstream": "test-registry", "batchSize": 10, "credentials": [],
            "rateLimits": [{"units": "domains", "limit": 10, "windowMs": 60_000}]}
    monkeypatch.setitem(bulk.BRIDGED, name, spec)
    monkeypatch.setitem(bulk.PROVIDERS, name, spec)
    monkeypatch.setitem(bulk.MAX_BATCH, name, spec["batchSize"])
    return name


def test_bridge_partial_duplicate_stale_and_indirect(monkeypatch, simulated_provider):
    p = simulated_provider
    domains = tuple(f"name{i}.com" for i in range(7))
    rows = [observation(p, domains[0], evidence="indexed"), observation(p, domains[1]),
            observation(p, domains[1]), observation(p, domains[2], checkedAt=verify.utc_after(-120)),
            observation(p, domains[3], source="wrong"), observation(p, domains[5]),
            observation(p, domains[6], status="registered", available=False)]
    rows[-2]["quote"]["registrar"] = "wrong"
    monkeypatch.setattr(verify, "request_batch", lambda *args: {"results": rows})
    reply = verify.fetch_checks(None, p, domains, {}, {})
    assert [reply.records[d].status for d in domains] == ["INCONCLUSIVE", "VERIFICATION_FAILED", "VERIFICATION_FAILED",
                                                        "VERIFICATION_FAILED", "VERIFICATION_FAILED",
                                                        "CONFIRMED_AVAILABLE", "REGISTERED"]
    assert "omitted" in reply.records[domains[4]].detail
    assert reply.records[domains[5]].registration_price is None
    assert "discard arbitrary" not in repr(reply)


def test_pause_lease_recovery_and_recheck(monkeypatch, tmp_path, simulated_provider, bridge):
    provider = simulated_provider
    domains = ["sensitive.com"]
    config = get_config()
    path = tmp_path / "verification.sqlite"
    with closing(verify.open_cache(path)) as db:
        verify.claim(db, provider)
        with pytest.raises(RuntimeError, match="lease"):
            verify.run_verification(tmp_path, config, provider, domains, 1)
        # Simulate abrupt exit with a dangling lease and unfinished request.
        with db:
            db.execute("UPDATE running SET started=0")
            db.execute("INSERT INTO requests(provider,started_at,domains_count) VALUES (?,?,?)", (provider, verify.now(), 1))
    assert verify.run_verification(tmp_path, config, provider, domains, 1) == 1
    assert verify.run_verification(tmp_path, config, provider, domains, 1) == 0
    assert len(bridge) == 1
    with closing(verify.open_cache(path)) as db:
        assert verify.batch_capacity(db, provider, 10) == 8
        assert db.execute("SELECT count(*) FROM running").fetchone() == (0,)
    monkeypatch.setattr(verify, "request_batch", lambda *a: {"error": "private", "retryAfter": 45, "httpStatus": 429})
    assert verify.run_verification(tmp_path, config, provider, domains, 1, recheck=True) == 1
    assert verify.run_verification(tmp_path, config, provider, domains, 1, recheck=True) == 0
    with closing(verify.open_cache(path)) as db:
        assert db.execute("SELECT count(*) FROM requests").fetchone() == (3,)
        blocked, reason = db.execute("SELECT blocked_until,reason FROM provider_limits").fetchone()
        assert blocked > verify.utc_after(40)
        assert "private" not in reason and "sensitive" not in reason
        assert db.execute("SELECT count(*) FROM running").fetchone() == (0,)


def test_invalid_missing_access_and_deadline(tmp_path, monkeypatch, simulated_provider, bridge):
    config = get_config()
    p = simulated_provider
    assert verify.run_verification(tmp_path, config, p, ["bad..net", "sub.sample.com"], 1) == 0
    assert not bridge
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    with pytest.raises(ValueError, match="Missing cloudflare"):
        verify.run_verification(tmp_path, config, "cloudflare", ["first.com"], 1)

    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired("private-search", 30)

    monkeypatch.setattr(subprocess, "run", timeout)
    assert verify.run_verification(tmp_path, config, p, ["first.com"], 1) == 1
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        assert db.execute("SELECT count(*) FROM requests").fetchone() == (1,)
        assert db.execute("SELECT detail FROM checks").fetchone() == ("Read-only bridge timed out",)


def test_checkpoint_migration_keeps_existing_rows(tmp_path):
    path = tmp_path / "verification.sqlite"
    with closing(sqlite3.connect(path)) as db:
        db.executescript(verify.SCHEMA)
        db.execute("INSERT INTO checks VALUES (1,'cloudflare','sample.com',?,'CONFIRMED_AVAILABLE',"
                   "'fixture',11,13,'USD',1,0)", (verify.now(),))
        db.commit()
    with closing(verify.open_cache(path)) as db:
        assert db.execute("SELECT upstream,evidence,domain FROM checks").fetchone() == ("cloudflare", "registry", "sample.com")
        with db:
            request = db.execute("INSERT INTO requests(provider,started_at,domains_count) VALUES ('dns',?,1)",
                                 (verify.now(),)).lastrowid
        verify.save_reply(db, request, "dns", verify.Reply({"first.com": verify.Check("DNS_NEGATIVE", "fixture")},
                                                           "response", 200), time.monotonic())
        assert db.execute("SELECT count(*) FROM checks").fetchone() == (2,)


@pytest.mark.parametrize("provider", ["rdap", "dns"])
def test_cli_observations_are_not_availability(monkeypatch, tmp_path, provider):
    requests = []

    def respond(request):
        requests.append(request)
        if provider == "dns":
            assert request.url.host == "cloudflare-dns.com" and request.url.params["type"] == "NS"
            return httpx.Response(200, json={"Status": 3})
        assert str(request.url) == "https://specific.example/test/domain/sample.co.uk"
        return httpx.Response(404, json={"errorCode": 404})

    inputs = tmp_path / "inputs"
    inputs.mkdir()
    (inputs / "iana-rdap.json").write_text(json.dumps({"services": [
        [["uk"], ["https://generic.example/"]],
        [["co.uk"], ["http://plain.example/", "https://specific.example/test/"]]
    ]}))
    factory = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kwargs: factory(transport=httpx.MockTransport(respond), **kwargs))
    assert main(["--work", str(tmp_path), "verify", "--provider", provider, "--limit", "1", "SAMPLE.co.uk."]) == 0
    assert len(requests) == 1
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        assert db.execute("SELECT domain,status,upstream FROM checks").fetchone() == (
            "sample.co.uk", "RDAP_NOT_FOUND" if provider == "rdap" else "DNS_NEGATIVE",
            "specific.example" if provider == "rdap" else "cloudflare-dns")


def test_rdap_per_suffix_window_counts_unfinished_requests(tmp_path):
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        db.executemany("INSERT INTO requests(provider,started_at,domains_count) VALUES ('rdap',?,1)",
                       [(verify.now(),)] * 50)
        assert not verify.rdap_capacity(db, "sample.is")
        assert verify.rdap_capacity(db, "sample.ie")
        assert verify.rdap_capacity(db, "sample.com")
        db.execute("UPDATE requests SET started_at=?", (verify.utc_after(-1801),))
        assert verify.rdap_capacity(db, "sample.is")


@pytest.mark.skipif(not bulk.BRIDGE.is_file(), reason="Run npm run build for integration with the compiled bridge")
def test_cli_through_real_node_bridge_with_offline_transport(tmp_path, monkeypatch):
    original = subprocess.run
    preload = Path(__file__).parent / "fixtures" / "offline-bridge.mjs"

    def run_offline(command, **kwargs):
        assert command[1:] == [str(bulk.BRIDGE)]
        return original([command[0], "--import", preload.resolve().as_uri(), command[1]], **kwargs)

    monkeypatch.setattr(subprocess, "run", run_offline)
    assert main(["--work", str(tmp_path), "verify", "--provider", "vercel", "--limit", "3", *FIXTURE["domains"]]) == 0
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        assert db.execute("""SELECT provider,domain,status,registration_price,total_initial_cost,renewal_term_price
                             FROM checks ORDER BY domain""").fetchall() == [
            ("vercel", "omitted.com", "VERIFICATION_FAILED", None, None, None),
            ("vercel", "sample.ai", "PREMIUM_AVAILABLE", None, 160, 170),
            ("vercel", "sample.com", "CONFIRMED_AVAILABLE", 10, 10, 12)]


def test_metered_error_preserves_budget_and_does_not_retry(monkeypatch, tmp_path, simulated_provider, bridge):
    spec = bulk.PROVIDERS[simulated_provider]
    monkeypatch.setitem(spec, "metered", True)
    monkeypatch.setitem(spec, "concurrency", 1)
    config = get_config()
    config["verification"][simulated_provider] = {"batch_size": 1, "concurrency": 2}
    domains = ["sample.com", "other.com"]
    with pytest.raises(ValueError, match="Invalid verification settings"):
        verify.run_verification(tmp_path, config, simulated_provider, domains, 10, allow_metered=True)
    config["verification"][simulated_provider]["concurrency"] = 1
    monkeypatch.setattr(verify, "request_batch", lambda *a: {"retryable": True, "httpStatus": 503})
    assert verify.run_verification(tmp_path, config, simulated_provider, domains, 10, allow_metered=True) == 1
    with closing(verify.open_cache(tmp_path / "verification.sqlite")) as db:
        assert db.execute("SELECT count(*) FROM requests").fetchone() == (1,)


def test_local_request_quota_counts_prior_calls(monkeypatch, tmp_path, simulated_provider, bridge):
    spec = bulk.PROVIDERS[simulated_provider]
    monkeypatch.setitem(spec, "rateLimits", [{"units": "requests", "limit": 1, "windowMs": 60_000}])
    config = get_config()
    assert verify.run_verification(tmp_path, config, simulated_provider, ["first.com"], 1) == 1
    assert verify.run_verification(tmp_path, config, simulated_provider, ["second.com"], 1) == 0
    assert len(bridge) == 1


@pytest.mark.parametrize("weights,limit,expected", [
    ({"requestsPerBatch": 8}, 60, 70),
    ({"requestsPerDomain": 1}, 60, 60),
    ({"requestsPerBatch": 2, "requestsPerDomain": 1}, 54, 44),
])
def test_request_quota_weights_multiple_http_calls_per_process(
        weights, limit, expected, monkeypatch, tmp_path, simulated_provider, bridge):
    spec = bulk.PROVIDERS[simulated_provider]
    for key, value in weights.items():
        monkeypatch.setitem(spec, key, value)
    monkeypatch.setitem(spec, "rateLimits", [{"units": "requests", "limit": limit, "windowMs": 60_000}])
    config = get_config()
    config["verification"][simulated_provider] = {"interval_seconds": 0.001, "concurrency": 2}
    domains = [f"sample{i}.com" for i in range(80)]
    assert verify.run_verification(tmp_path, config, simulated_provider, domains, 80) == expected
    assert verify.run_verification(tmp_path, config, simulated_provider, domains, 80) == 0
    assert sum(len(call["domains"]) for call in bridge) == expected


def test_credential_and_domain_absent_from_transport_failure():
    def respond(request):
        raise httpx.ReadError("do-not-echo private-search", request=request)

    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        env = {"CLOUDFLARE_ACCOUNT_ID": "fixture", "CLOUDFLARE_API_TOKEN": "do-not-echo"}
        result = verify.fetch_checks(client, "cloudflare", ("private-search.com",), env, {})
        assert result.retry
        assert result.outcome == result.records["private-search.com"].detail == "Transport failed"
