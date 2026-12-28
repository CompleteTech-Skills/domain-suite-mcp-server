"""Translate observations and registrar checks into explicit availability states."""

from contextlib import closing
import time

import pyarrow as pa

from .model import literal, note_stage, values
from .verification import RESERVED, open_cache, utc_after


def copy_table(db, cache, name, sql):
    cursor = cache.execute(sql)
    names = [column[0] for column in cursor.description]
    rows = cursor.fetchall()
    schema = {
        "request_id": pa.int64(), "domains_count": pa.int64(), "http_status": pa.int32(),
        "registration_price": pa.float64(), "renewal_price": pa.float64(), "minimum_years": pa.int32(),
        "premium": pa.int8(), "elapsed_seconds": pa.float64(), "transfer_price": pa.float64(),
        "total_initial_cost": pa.float64(), "mandatory_fees": pa.float64(), "fees_included": pa.int8(),
        "reported_amount": pa.float64(), "renewal_term_price": pa.float64(), "exact": pa.int8(),
    }
    table = pa.table({name: pa.array([row[i] for row in rows], type=schema.get(name, pa.string()))
                      for i, name in enumerate(names)})
    db.register("checkpoint_transfer", table)
    db.execute(f"CREATE OR REPLACE TABLE {name} AS SELECT * FROM checkpoint_transfer")
    db.unregister("checkpoint_transfer")


def refresh_evidence(db, work, config):
    start = time.monotonic()
    with closing(open_cache(work / "verification.sqlite")) as cache:
        cache.execute("BEGIN")
        copy_table(db, cache, "verification_requests", "SELECT * FROM requests")
        copy_table(db, cache, "verification_events", "SELECT * FROM checks")
        copy_table(db, cache, "verification_limits", "SELECT * FROM provider_limits")
    freshness = literal(utc_after(-3600 * config["cache_hours"]))
    db.execute(f"""CREATE OR REPLACE TABLE latest_provider_results AS
        SELECT * FROM verification_events WHERE checked_at BETWEEN {freshness} AND {literal(utc_after(0))}
        QUALIFY row_number() OVER (PARTITION BY domain, provider ORDER BY
            status='VERIFICATION_FAILED', checked_at DESC, request_id DESC)=1""")
    # Keep ad hoc checks available for explicit comparisons. Project only the
    # sparse set of observations and policy names onto the current inventory
    # before deriving candidate facts, published quotes or coverage metrics.
    reserved_rows = values([(domain,) for domain in sorted(RESERVED)])
    db.execute(f"""CREATE OR REPLACE TABLE inventory_domains AS
        WITH policy(domain) AS (VALUES {reserved_rows}), observed AS (
            SELECT domain FROM latest_provider_results
            UNION SELECT domain FROM policy
        )
        SELECT o.domain, l.label, e.extension, p.domain IS NOT NULL AS policy_reserved
        FROM observed o JOIN labels l ON l.label=split_part(o.domain,'.',1) AND l.is_valid
        JOIN extensions e ON e.extension=substr(o.domain,strpos(o.domain,'.')+1)
        LEFT JOIN policy p ON p.domain=o.domain""")
    db.execute("""CREATE OR REPLACE VIEW inventory_provider_results AS
        SELECT * FROM latest_provider_results SEMI JOIN inventory_domains USING(domain)""")
    db.execute("""CREATE OR REPLACE VIEW verification_results AS
        SELECT domain, provider AS registrar, upstream, seller, checked_at, status, provider_status, evidence, detail, registration_price,
               renewal_price, renewal_term_price, transfer_price, currency,
               CASE WHEN units IS NULL AND provider IN ('cloudflare','porkbun') THEN 'major' ELSE units END AS units,
               mandatory_fees, fees_included::BOOLEAN AS fees_included,
               coalesce(exact::BOOLEAN, provider IN ('cloudflare','porkbun')) AS exact,
               reported_amount, promotion, minimum_years, premium::BOOLEAN AS premium,
               coalesce(total_initial_cost,
                   CASE WHEN minimum_years=1 AND (mandatory_fees IS NULL OR mandatory_fees=0 OR fees_included) THEN registration_price
                        WHEN minimum_years>1 AND provider='cloudflare'
                             THEN registration_price+(minimum_years-1)*renewal_price END) AS initial_term_price
        FROM latest_provider_results""")
    db.execute("""CREATE OR REPLACE VIEW registrar_quotes AS
        SELECT * FROM verification_results SEMI JOIN inventory_domains USING(domain) WHERE evidence='registry'
          AND status IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE')""")
    db.execute("""CREATE OR REPLACE TEMP TABLE live_signals AS
        SELECT split_part(domain, '.', 1) AS label, substr(domain, strpos(domain, '.')+1) AS extension,
               bool_or(evidence='registry' AND status IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE')) AS available,
               bool_or(evidence='registry' AND status='PREMIUM_AVAILABLE') AS premium_available,
               bool_or(evidence='registry' AND status='CONFIRMED_AVAILABLE' AND exact AND premium=0) AS standard_quoted,
               bool_or(status='REGISTERED') AS registered,
               bool_or(status='REGISTERED' AND evidence IN ('registry','rdap')) AS authoritative_registration,
               bool_or(status='RESERVED') AS reserved,
               bool_or(status='RESERVED' AND evidence='registry') AS authoritative_reservation,
               bool_or(status='UNAVAILABLE') AS unavailable,
               bool_or(status='RESTRICTED') AS restricted,
               bool_or(status='RESTRICTED' AND evidence='registry') AS authoritative_restriction,
               bool_or(status='UNSUPPORTED') AS unsupported,
               bool_or(status='RDAP_NOT_FOUND') AS rdap_negative,
               bool_or(status='DELEGATION_OBSERVED') AS dns_positive,
               bool_or(status='DNS_NEGATIVE') AS dns_negative,
               bool_or(status='INCONCLUSIVE') AS inconclusive,
               bool_or(status='VERIFICATION_FAILED') AS failed,
               max(checked_at) AS checked_at,
               max(checked_at) FILTER (WHERE evidence='registry' AND status IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE')) AS availability_at,
               max(checked_at) FILTER (WHERE status='REGISTERED') AS registered_at,
               string_agg(DISTINCT provider, ';' ORDER BY provider) AS live_providers,
               string_agg(DISTINCT upstream, ';' ORDER BY upstream) AS live_upstreams,
               string_agg(DISTINCT evidence, ';' ORDER BY evidence) AS evidence_types,
               string_agg(DISTINCT detail, '; ' ORDER BY detail) FILTER (
                   WHERE status IN ('VERIFICATION_FAILED','INCONCLUSIVE','UNAVAILABLE','RESTRICTED','UNSUPPORTED')) AS verification_issue
          FROM inventory_provider_results GROUP BY label, extension""")
    db.execute("""CREATE OR REPLACE TEMP TABLE preferred_quotes AS
        SELECT *, split_part(domain, '.', 1) AS label, substr(domain, strpos(domain, '.')+1) AS extension
        FROM registrar_quotes
        WHERE exact AND currency IS NOT NULL AND units IS NOT NULL AND minimum_years IS NOT NULL
              AND initial_term_price IS NOT NULL AND (fees_included IS DISTINCT FROM false OR mandatory_fees IS NOT NULL)
        QUALIFY count(DISTINCT (currency, units, minimum_years)) OVER (PARTITION BY domain)=1
            AND row_number() OVER (PARTITION BY domain ORDER BY initial_term_price, registrar)=1""")
    db.execute("""CREATE OR REPLACE TABLE coverage_status AS
        SELECT e.extension, count(c.source) AS datasets, string_agg(c.source, ';' ORDER BY c.source) AS local_sources,
               max(c.snapshot) AS last_snapshot
        FROM extensions e LEFT JOIN bulk_coverage c USING (extension) GROUP BY e.extension""")
    db.execute("""CREATE OR REPLACE TABLE domain_facts AS
        WITH signals AS (
            SELECT coalesce(b.label, s.label, r.label) AS label,
                   coalesce(b.extension, s.extension, r.extension) AS extension,
                   b.local_sources, b.observed_date, b.zone_date, b.zone_hit, b.recent_observation, b.historical_observation,
                   s.* EXCLUDE(label, extension), r.label IS NOT NULL AS policy_reserved
            FROM bulk_summary b FULL JOIN live_signals s USING (label, extension)
            FULL JOIN (SELECT label, extension FROM inventory_domains WHERE policy_reserved) r
              ON r.label=coalesce(b.label, s.label) AND r.extension=coalesce(b.extension, s.extension)
        ), conflicts AS (
            SELECT *, coalesce(available AND (registered OR reserved OR unavailable OR restricted OR policy_reserved
                     OR (zone_hit AND (zone_date IS NULL OR zone_date>=try_cast(left(availability_at,10) AS DATE))))
                     OR (registered AND reserved) OR (premium_available AND standard_quoted), false) AS conflict
            FROM signals
        ), chosen AS (
            SELECT s.*, p.registrar, p.registration_price, p.renewal_price, p.currency, p.transfer_price, p.mandatory_fees,
                   p.fees_included, p.promotion, p.units, p.minimum_years, p.initial_term_price,
                   CASE WHEN premium_available THEN true ELSE p.premium END AS premium, p.checked_at AS quote_timestamp,
                   CASE
                    WHEN conflict THEN 'UNKNOWN'
                    WHEN policy_reserved OR reserved THEN 'RESERVED'
                    WHEN premium_available THEN 'PREMIUM_AVAILABLE'
                    WHEN available THEN 'CONFIRMED_AVAILABLE'
                    WHEN registered OR zone_hit THEN 'REGISTERED'
                    WHEN restricted THEN 'RESTRICTED'
                    WHEN unavailable OR inconclusive THEN 'UNKNOWN'
                    WHEN rdap_negative THEN 'POTENTIALLY_AVAILABLE'
                    WHEN failed THEN 'VERIFICATION_FAILED'
                    WHEN unsupported THEN 'UNSUPPORTED'
                    WHEN recent_observation OR historical_observation OR dns_positive THEN 'UNKNOWN'
                    WHEN coalesce(c.datasets,0)>0 THEN 'POTENTIALLY_AVAILABLE'
                    ELSE 'UNKNOWN'
                   END AS availability_status
            FROM conflicts s LEFT JOIN preferred_quotes p ON p.label=s.label AND p.extension=s.extension AND NOT s.conflict
            JOIN coverage_status c ON c.extension=s.extension
        )
        SELECT *, CASE
                WHEN policy_reserved THEN 'RFC 6761'
                WHEN live_providers IS NOT NULL THEN live_providers
                WHEN zone_hit THEN 'registry zone delegation'
                ELSE 'bulk observation'
            END AS verification_method,
            CASE WHEN policy_reserved THEN NULL ELSE coalesce(CASE
                WHEN availability_status IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE') THEN availability_at
                WHEN availability_status='REGISTERED' THEN registered_at END, checked_at, observed_date::VARCHAR) END AS verification_timestamp,
            CASE
                WHEN conflict THEN 'LOW'
                WHEN policy_reserved OR availability_status IN ('CONFIRMED_AVAILABLE','PREMIUM_AVAILABLE')
                     OR authoritative_registration AND availability_status='REGISTERED'
                     OR authoritative_reservation AND availability_status='RESERVED'
                     OR authoritative_restriction AND availability_status='RESTRICTED' THEN 'HIGH'
                WHEN availability_status IN ('REGISTERED','RESERVED','RESTRICTED')
                     OR rdap_negative AND availability_status='POTENTIALLY_AVAILABLE' THEN 'MEDIUM'
                WHEN historical_observation OR recent_observation OR dns_positive OR unavailable THEN 'LOW'
            END AS verification_confidence,
            concat_ws('; ', CASE WHEN conflict THEN 'Sources disagree' END,
                verification_issue, CASE WHEN dns_negative THEN 'No DNS delegation observed' END,
                CASE WHEN rdap_negative THEN 'No RDAP registration object' END,
                CASE WHEN historical_observation OR recent_observation THEN 'Historical or observed domain' END) AS evidence_notes
        FROM chosen""")
    db.execute("""CREATE OR REPLACE TABLE pair_facts AS
        SELECT label, max(availability_status) FILTER (WHERE extension='com') AS com_status,
               max(availability_status) FILTER (WHERE extension='ai') AS ai_status
        FROM domain_facts WHERE extension IN ('com','ai') GROUP BY label""")
    db.execute("""CREATE OR REPLACE VIEW pair_defaults AS SELECT
         CASE WHEN coalesce(max(datasets) FILTER(WHERE extension='com'),0)>0 THEN 'POTENTIALLY_AVAILABLE' ELSE 'UNKNOWN' END AS com_default,
         CASE WHEN coalesce(max(datasets) FILTER(WHERE extension='ai'),0)>0 THEN 'POTENTIALLY_AVAILABLE' ELSE 'UNKNOWN' END AS ai_default
         FROM coverage_status""")
    note_stage(work, "evidence_refresh", start, event_count=db.execute("SELECT count(*) FROM verification_events").fetchone()[0])
