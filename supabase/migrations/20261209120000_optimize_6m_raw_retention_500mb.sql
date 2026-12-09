-- ============================================================
-- Migration: Maximize 5-minute raw data retention (6+ months)
-- within Supabase 500 MB free-tier limit:
--   1. Replace 7 redundant/bloated indexes on historian_logs
--      with 1 compact composite index (timestamp DESC, tag_id)
--      alongside primary key (reclaiming ~20 MB dead index bloat
--      and cutting future index storage by ~65%).
--   2. Raise cleanup-old-raw-data safety ceiling from 14d to 240d.
--   3. Prune cron.job_run_details (>7d), net._http_response (>7d),
--      and gis_sync_logs (>30d) daily so audit logs stay <2 MB.
--   4. Add get_storage_health() RPC (service_role only) for
--      capacity-aware retention trimming in export-historian-data.
-- ============================================================

-- 1. Slim down historian_logs indexes (keep PK + 1 compact composite index)
DROP INDEX IF EXISTS public.idx_historian_logs_config;
DROP INDEX IF EXISTS public.idx_historian_logs_tag_section;
DROP INDEX IF EXISTS public.idx_historian_logs_timestamp;
DROP INDEX IF EXISTS public.idx_historian_logs_tag_time;
DROP INDEX IF EXISTS public.idx_historian_logs_section_time;
DROP INDEX IF EXISTS public.idx_historian_tag_time;
DROP INDEX IF EXISTS public.idx_historian_section_time;

CREATE INDEX IF NOT EXISTS idx_historian_logs_ts_tag
  ON public.historian_logs USING btree ("timestamp" DESC, tag_id);

-- 2. Update cleanup-old-raw-data safety ceiling from 14 days to 240 days
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'cleanup-old-raw-data';

SELECT cron.schedule(
  'cleanup-old-raw-data',
  '0 0 * * *',
  $$DELETE FROM public.historian_logs WHERE timestamp < NOW() - INTERVAL '240 days'$$
);

-- 3. Immediate + daily pruning of high-churn system/audit logs
DELETE FROM cron.job_run_details WHERE end_time < NOW() - INTERVAL '7 days';
DELETE FROM net._http_response WHERE created < NOW() - INTERVAL '7 days';
DELETE FROM public.gis_sync_logs WHERE triggered_at < NOW() - INTERVAL '30 days';

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'cleanup-system-logs';

SELECT cron.schedule(
  'cleanup-system-logs',
  '15 0 * * *',
  $$
  DELETE FROM cron.job_run_details WHERE end_time < NOW() - INTERVAL '7 days';
  DELETE FROM net._http_response WHERE created < NOW() - INTERVAL '7 days';
  DELETE FROM public.gis_sync_logs WHERE triggered_at < NOW() - INTERVAL '30 days';
  $$
);

-- 4. Storage health RPC for capacity-aware retention (service_role only)
CREATE OR REPLACE FUNCTION public.get_storage_health()
RETURNS TABLE (
  db_bytes bigint,
  historian_bytes bigint,
  historian_live_rows bigint,
  historian_dead_rows bigint
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    pg_database_size(current_database())::bigint AS db_bytes,
    pg_total_relation_size('public.historian_logs'::regclass)::bigint AS historian_bytes,
    COALESCE(pg_stat_get_live_tuples('public.historian_logs'::regclass), 0)::bigint AS historian_live_rows,
    COALESCE(pg_stat_get_dead_tuples('public.historian_logs'::regclass), 0)::bigint AS historian_dead_rows;
$$;

REVOKE ALL ON FUNCTION public.get_storage_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_storage_health() TO service_role;
