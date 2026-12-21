-- ============================================================
-- Migration:
--   1. Raise scada-ingest-cron pg_net timeout from 60s to 120s
--      to accommodate the 90s MQTT capture window.
--   2. Drop stale trg_consumption_updated trigger on consumption_data
--      (consumption_data has no updated_at column, which caused UPDATEs
--      in refresh_consumption_from_historian() to fail).
--   3. Guard refresh_consumption_from_historian() against
--      single-step corrupted totalizer spikes / backward resets.
-- ============================================================

DROP TRIGGER IF EXISTS trg_consumption_updated ON public.consumption_data;

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'scada-ingest-cron';

SELECT cron.schedule(
  'scada-ingest-cron',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url                  := 'https://kpzlcjgopkyyioimihae.supabase.co/functions/v1/scada-ingest',
    headers              := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT cron_secret FROM public.gis_config ORDER BY created_at DESC LIMIT 1)
    ),
    body                 := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

CREATE OR REPLACE FUNCTION public.refresh_consumption_from_historian(
  _from timestamptz DEFAULT (now() - interval '2 hours'),
  _to   timestamptz DEFAULT now()
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows         integer := 0;
  v_from_aligned timestamptz;
BEGIN
  v_from_aligned := date_trunc('hour', _from AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';

  WITH raw_src AS (
    SELECT
      id,
      CASE
        WHEN tag_id = 'INT-Totalizer'  THEN 'intake'
        WHEN tag_id = 'WTP-Totalizer'  THEN 'wtp'
        WHEN tag_id = 'OHT1-Totalizer' THEN 'oht-1'
        WHEN tag_id = 'OHT2-Totalizer' THEN 'oht-2'
        WHEN tag_id = 'OHT3-Totalizer' THEN 'oht-3'
      END AS sect,
      timestamp AS ts,
      value
    FROM public.historian_logs
    WHERE timestamp >= (v_from_aligned - interval '2 hours')
      AND timestamp <  _to
      AND tag_id IN ('INT-Totalizer','WTP-Totalizer','OHT1-Totalizer','OHT2-Totalizer','OHT3-Totalizer')
      AND value IS NOT NULL
  ),
  with_lag AS (
    SELECT
      sect,
      ts,
      (ts AT TIME ZONE 'Asia/Kolkata') AS ist_ts,
      value,
      LAG(value) OVER (PARTITION BY sect ORDER BY ts, id) AS prev_value,
      LAG(ts)    OVER (PARTITION BY sect ORDER BY ts, id) AS prev_ts
    FROM raw_src
    WHERE sect IS NOT NULL
  ),
  hourly AS (
    SELECT
      sect,
      date_trunc('hour', ist_ts)::date AS d,
      extract(hour FROM date_trunc('hour', ist_ts))::int AS h,
      COALESCE(
        SUM(
          CASE
            WHEN prev_value IS NULL OR prev_ts IS NULL THEN 0
            WHEN value < prev_value THEN 0
            WHEN (value - prev_value) > GREATEST(500.0, 500.0 * EXTRACT(EPOCH FROM (ts - prev_ts)) / 3600.0) THEN 0
            ELSE (value - prev_value)
          END
        ),
        0
      ) AS hourly_use,
      MIN(value) AS tot_start,
      MAX(value) AS tot_end
    FROM with_lag
    WHERE ts >= v_from_aligned
      AND ts <  _to
    GROUP BY sect, date_trunc('hour', ist_ts)
  )
  INSERT INTO public.consumption_data (
    section, date, hour, hourly_consumption, daily_consumption, totalizer_start, totalizer_end
  )
  SELECT sect, d, h, hourly_use, 0, tot_start, tot_end
  FROM hourly
  ON CONFLICT (section, date, COALESCE(hour, -1))
  DO UPDATE SET
    hourly_consumption = EXCLUDED.hourly_consumption,
    totalizer_start    = EXCLUDED.totalizer_start,
    totalizer_end      = EXCLUDED.totalizer_end;

  GET DIAGNOSTICS v_rows = ROW_COUNT;

  INSERT INTO public.consumption_data (
    section, date, hour, hourly_consumption, daily_consumption, totalizer_start, totalizer_end
  )
  SELECT
    c2.section,
    c2.date,
    NULL::integer,
    0,
    COALESCE(SUM(c2.hourly_consumption), 0),
    MIN(c2.totalizer_start),
    MAX(c2.totalizer_end)
  FROM public.consumption_data c2
  JOIN (
    SELECT DISTINCT
      CASE
        WHEN tag_id = 'INT-Totalizer'  THEN 'intake'
        WHEN tag_id = 'WTP-Totalizer'  THEN 'wtp'
        WHEN tag_id = 'OHT1-Totalizer' THEN 'oht-1'
        WHEN tag_id = 'OHT2-Totalizer' THEN 'oht-2'
        WHEN tag_id = 'OHT3-Totalizer' THEN 'oht-3'
      END AS section,
      (timestamp AT TIME ZONE 'Asia/Kolkata')::date AS date
    FROM public.historian_logs
    WHERE timestamp >= v_from_aligned
      AND timestamp <  _to
      AND tag_id IN ('INT-Totalizer','WTP-Totalizer','OHT1-Totalizer','OHT2-Totalizer','OHT3-Totalizer')
      AND value IS NOT NULL
  ) a ON a.section = c2.section AND a.date = c2.date
  WHERE c2.hour IS NOT NULL
    AND a.section IS NOT NULL
  GROUP BY c2.section, c2.date
  ON CONFLICT (section, date, COALESCE(hour, -1))
  DO UPDATE SET
    daily_consumption = EXCLUDED.daily_consumption,
    totalizer_start   = EXCLUDED.totalizer_start,
    totalizer_end     = EXCLUDED.totalizer_end;

  RETURN v_rows;
END;
$$;
