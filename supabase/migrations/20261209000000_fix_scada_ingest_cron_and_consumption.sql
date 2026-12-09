-- ============================================================
-- Migration: Increase scada-ingest-cron timeout to 45000ms for
-- 32s MQTT capture window, ensure consumption_data totalizer
-- columns exist, and fix refresh_consumption_from_historian
-- to bucket in IST (Asia/Kolkata) with 2h LAG lookback.
-- ============================================================

-- 1. Raise scada-ingest-cron pg_net timeout from 35s to 45s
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
    timeout_milliseconds := 45000
  );
  $$
);

-- 2. Ensure totalizer_start / totalizer_end columns exist on consumption_data
ALTER TABLE public.consumption_data
  ADD COLUMN IF NOT EXISTS totalizer_start numeric,
  ADD COLUMN IF NOT EXISTS totalizer_end numeric;

-- 3. Update refresh_consumption_from_historian for IST bucketing,
--    2-hour LAG lookback across hour boundaries, and totalizer_start/end.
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
  -- Align _from down to the start of its IST hour so partial-hour windows
  -- never overwrite an earlier hour bucket with incomplete data.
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
      LAG(value) OVER (PARTITION BY sect ORDER BY ts, id) AS prev_value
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
            WHEN prev_value IS NULL THEN 0
            ELSE GREATEST(value - prev_value, 0)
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
    totalizer_end      = EXCLUDED.totalizer_end,
    updated_at         = now();

  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- Upsert daily summary rows (hour IS NULL) for all affected (section, IST date)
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
    totalizer_end     = EXCLUDED.totalizer_end,
    updated_at        = now();

  RETURN v_rows;
END;
$$;
