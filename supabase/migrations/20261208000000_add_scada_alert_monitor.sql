CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS supabase_vault;

CREATE TABLE public.scada_alert_state (
  station_id text PRIMARY KEY CHECK (station_id = '@site' OR station_id ~ '^[a-z0-9_-]{1,32}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 0,
  history jsonb,
  evidence jsonb,
  state jsonb,
  collector jsonb,
  attempt_token uuid,
  last_completed_token uuid,
  last_digest_attempt date,
  last_attempt_at timestamptz,
  retry_at timestamptz,
  test_verified boolean NOT NULL DEFAULT false,
  last_delivery_status integer,
  last_cron_request_id bigint
);

ALTER TABLE public.scada_alert_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scada_alert_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.scada_alert_state TO service_role;

-- Called only when configured rows are missing. The lateral lookup uses the
-- existing (tag_id, section, timestamp DESC) historian index for each tag.
CREATE FUNCTION public.scada_alert_bootstrap(station_tags jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  station record;
  seed jsonb;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('scada-alert-bootstrap'));
  INSERT INTO public.scada_alert_state(station_id) VALUES ('@site')
  ON CONFLICT (station_id) DO NOTHING;

  FOR station IN SELECT key, value FROM pg_catalog.jsonb_each(station_tags) LOOP
    IF EXISTS (SELECT 1 FROM public.scada_alert_state WHERE station_id = station.key) THEN
      CONTINUE;
    END IF;
    SELECT pg_catalog.jsonb_build_object(
      'lastActiveAt', EXTRACT(epoch FROM max(reading.timestamp)) * 1000,
      'readings', COALESCE(pg_catalog.jsonb_object_agg(tag.id, reading.value)
        FILTER (WHERE reading.value IS NOT NULL), '{}'::jsonb)
    ) INTO seed
    FROM pg_catalog.jsonb_array_elements_text(station.value->'tags') AS tag(id)
    LEFT JOIN LATERAL (
      SELECT h.timestamp, h.value
      FROM public.historian_logs h
      WHERE h.tag_id = tag.id AND h.section = station.value->>'section'
        AND h.timestamp <= clock_timestamp()
      ORDER BY h.timestamp DESC
      LIMIT 1
    ) reading ON true;

    INSERT INTO public.scada_alert_state(station_id, history) VALUES (station.key, seed);
  END LOOP;
END;
$$;

-- The monitor never writes station evidence. Overlapping captures compare
-- versions before replacing a station's bounded evidence object.
CREATE FUNCTION public.scada_alert_write_evidence(updates jsonb, latest_collector jsonb)
RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  incoming record;
BEGIN
  IF latest_collector IS NOT NULL THEN
    UPDATE public.scada_alert_state
    SET collector = latest_collector || pg_catalog.jsonb_build_object('lastSuccessAt',
      CASE WHEN latest_collector->>'lastResult' = 'ok' THEN latest_collector->'lastAttemptAt'
           ELSE collector->'lastSuccessAt' END)
    WHERE station_id = '@site' AND (
      collector IS NULL OR
      (collector->>'lastAttemptAt')::bigint < (latest_collector->>'lastAttemptAt')::bigint
    );
  END IF;

  FOR incoming IN
    SELECT * FROM pg_catalog.jsonb_to_recordset(updates)
      AS entry(station_id text, version integer, evidence jsonb)
    ORDER BY station_id
  LOOP
    UPDATE public.scada_alert_state
    SET evidence = incoming.evidence, history = NULL, version = version + 1
    WHERE station_id = incoming.station_id AND station_id <> '@site' AND version = incoming.version;

    IF FOUND THEN
      RETURN NEXT incoming.station_id;
    END IF;
  END LOOP;
END;
$$;

-- Reserve one delivery slot atomically before contacting Slack. The slots
-- share the cron phase (:03, :08, ...), so normal cron jitter skips no slots.
CREATE FUNCTION public.scada_alert_claim_delivery(
  expected_version integer, token uuid, sending_test boolean, digest_date date DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  site public.scada_alert_state%ROWTYPE;
  claimed_at timestamptz := clock_timestamp();
  slot_origin constant timestamptz := '2000-01-01 00:03:00+00';
BEGIN
  SELECT * INTO STRICT site FROM public.scada_alert_state WHERE station_id = '@site' FOR UPDATE;
  IF sending_test AND site.test_verified THEN RETURN 'already_verified'; END IF;
  IF site.version <> expected_version THEN RETURN 'stale'; END IF;
  IF site.retry_at > claimed_at THEN RETURN 'backoff'; END IF;
  IF digest_date = site.last_digest_attempt THEN RETURN 'digest_reserved'; END IF;
  IF site.last_attempt_at > claimed_at - interval '30 seconds'
    OR pg_catalog.date_bin(interval '5 minutes', site.last_attempt_at, slot_origin)
      = pg_catalog.date_bin(interval '5 minutes', claimed_at, slot_origin) THEN
    RETURN 'occupied';
  END IF;

  UPDATE public.scada_alert_state
  SET attempt_token = token, last_attempt_at = claimed_at,
      last_digest_attempt = COALESCE(digest_date, last_digest_attempt)
  WHERE station_id = '@site';
  RETURN 'claimed';
END;
$$;

CREATE FUNCTION public.scada_alert_finish_delivery(
  token uuid, delivery_status integer, next_retry timestamptz, sent_test boolean, delivered_state jsonb,
  digest_date date DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  UPDATE public.scada_alert_state
  SET attempt_token = NULL,
      last_completed_token = token,
      last_delivery_status = delivery_status,
      -- A timeout means the webhook may have accepted the digest. Only a
      -- definitive rate-limit rejection releases that day's reservation.
      last_digest_attempt = CASE WHEN delivery_status = 429 AND digest_date = last_digest_attempt
                                 THEN NULL ELSE last_digest_attempt END,
      retry_at = CASE WHEN delivery_status = 429 THEN GREATEST(retry_at, next_retry) ELSE NULL END,
      test_verified = test_verified OR (delivery_status IS NOT DISTINCT FROM 200 AND sent_test),
      state = CASE WHEN delivery_status = 200 AND NOT sent_test THEN delivered_state ELSE state END,
      version = version + 1
  WHERE station_id = '@site' AND attempt_token = token;
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.scada_alert_state WHERE station_id = '@site' AND last_completed_token = token
  );
END;
$$;

CREATE FUNCTION public.scada_alert_request_sweep()
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  secret_value text;
  request_id bigint;
BEGIN
  SELECT decrypted_secret INTO STRICT secret_value FROM vault.decrypted_secrets
  WHERE name = 'bhua_bicchiya_alert_cron_secret';

  SELECT net.http_post(
    url := 'https://kpzlcjgopkyyioimihae.supabase.co/functions/v1/scada-alert-monitor',
    headers := pg_catalog.jsonb_build_object('Content-Type', 'application/json', 'x-alert-cron-secret', secret_value),
    body := '{"action":"sweep"}'::jsonb,
    timeout_milliseconds := 18000
  ) INTO request_id;
  UPDATE public.scada_alert_state SET last_cron_request_id = request_id WHERE station_id = '@site';
  RETURN request_id;
END;
$$;

-- Run explicitly after the dry run and one successful Slack delivery test.
-- Configuring the same named job again updates its existing schedule.
CREATE FUNCTION public.scada_alert_activate_schedule(cron_secret text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  secret_id uuid;
BEGIN
  IF cron_secret IS NULL OR cron_secret !~ '^[0-9A-Fa-f]{32,}$' THEN
    RAISE EXCEPTION 'Invalid alert cron secret';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.scada_alert_state WHERE station_id = '@site' AND test_verified) THEN
    RAISE EXCEPTION 'Alert delivery test has not succeeded';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('scada-alert-schedule'));
  SELECT id INTO secret_id FROM vault.secrets WHERE name = 'bhua_bicchiya_alert_cron_secret';
  IF secret_id IS NULL THEN
    PERFORM vault.create_secret(cron_secret, 'bhua_bicchiya_alert_cron_secret', 'Bhua Bicchiya alert monitor cron authentication');
  ELSE
    PERFORM vault.update_secret(secret_id, cron_secret);
  END IF;

  RETURN cron.schedule('bhua-bicchiya-scada-alert-monitor', '3-58/5 * * * *',
    'SELECT public.scada_alert_request_sweep()');
END;
$$;

REVOKE ALL ON FUNCTION public.scada_alert_bootstrap(jsonb),
  public.scada_alert_write_evidence(jsonb, jsonb),
  public.scada_alert_claim_delivery(integer, uuid, boolean, date),
  public.scada_alert_finish_delivery(uuid, integer, timestamptz, boolean, jsonb, date),
  public.scada_alert_request_sweep(), public.scada_alert_activate_schedule(text)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.scada_alert_bootstrap(jsonb),
  public.scada_alert_write_evidence(jsonb, jsonb),
  public.scada_alert_claim_delivery(integer, uuid, boolean, date),
  public.scada_alert_finish_delivery(uuid, integer, timestamptz, boolean, jsonb, date),
  public.scada_alert_activate_schedule(text) TO service_role;
