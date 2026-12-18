-- ============================================================
-- Migration: Archive-first retention & log diet (500 MB free-tier safe)
--   1. Extend data_exports with export_type, compressed_bytes, compression
--      and deduplicate/enforce uniqueness on (export_type, period_start, period_end).
--   2. Slim gis_sync_logs: keep 7 days, clear request_payload on >24h successful rows
--      (preserves latest sync inspection & Garud portal sync untouched).
--   3. Tighten cron.job_run_details and net._http_response pruning to 3 days.
--   4. Guard cleanup-old-raw-data so historian_logs (>60d) are only deleted after
--      a verified raw_monthly archive exists in data_exports.
-- ============================================================

-- 1. Extend data_exports metadata
ALTER TABLE public.data_exports
  ADD COLUMN IF NOT EXISTS export_type text NOT NULL DEFAULT 'summary_quarterly',
  ADD COLUMN IF NOT EXISTS compressed_bytes bigint,
  ADD COLUMN IF NOT EXISTS compression text NOT NULL DEFAULT 'none';

-- Deduplicate any repeated quarterly export rows (keep downloaded/latest)
DELETE FROM public.data_exports d
WHERE d.id IN (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY export_type, ((period_start AT TIME ZONE 'UTC')::date), ((period_end AT TIME ZONE 'UTC')::date)
        ORDER BY COALESCE(downloaded, false) DESC, COALESCE(email_sent, false) DESC, created_at DESC, id DESC
      ) AS rn
    FROM public.data_exports
  ) ranked
  WHERE ranked.rn > 1
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_data_exports_type_period_unique
  ON public.data_exports (
    export_type,
    ((period_start AT TIME ZONE 'UTC')::date),
    ((period_end AT TIME ZONE 'UTC')::date)
  );

-- 2. Immediate & scheduled log diet (keeps Garud GIS sync & latest 24h logs intact)
DELETE FROM cron.job_run_details WHERE end_time < NOW() - INTERVAL '3 days';
DELETE FROM net._http_response WHERE created < NOW() - INTERVAL '3 days';
UPDATE public.gis_sync_logs
SET request_payload = NULL
WHERE success = true
  AND request_payload IS NOT NULL
  AND triggered_at < NOW() - INTERVAL '24 hours';
DELETE FROM public.gis_sync_logs WHERE triggered_at < NOW() - INTERVAL '7 days';

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'cleanup-system-logs';

SELECT cron.schedule(
  'cleanup-system-logs',
  '15 0 * * *',
  $$
  DELETE FROM cron.job_run_details WHERE end_time < NOW() - INTERVAL '3 days';
  DELETE FROM net._http_response WHERE created < NOW() - INTERVAL '3 days';
  UPDATE public.gis_sync_logs
  SET request_payload = NULL
  WHERE success = true
    AND request_payload IS NOT NULL
    AND triggered_at < NOW() - INTERVAL '24 hours';
  DELETE FROM public.gis_sync_logs WHERE triggered_at < NOW() - INTERVAL '7 days';
  $$
);

-- 3. Archive-first guard on cleanup-old-raw-data:
--    Never delete raw historian_logs older than 60 days unless covered by a verified raw_monthly archive
--    (or emergency 365-day ceiling).
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'cleanup-old-raw-data';

SELECT cron.schedule(
  'cleanup-old-raw-data',
  '0 0 * * *',
  $$
  DELETE FROM public.historian_logs h
  WHERE (
    h.timestamp < NOW() - INTERVAL '60 days'
    AND EXISTS (
      SELECT 1
      FROM public.data_exports e
      WHERE e.export_type = 'raw_monthly'
        AND e.status IN ('archived', 'exported')
        AND h.timestamp >= e.period_start
        AND h.timestamp < e.period_end
    )
  ) OR h.timestamp < NOW() - INTERVAL '365 days';
  $$
);
