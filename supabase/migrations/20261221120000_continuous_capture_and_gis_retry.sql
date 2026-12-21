-- ============================================================
-- Migration:
--   1. Add live_stations jsonb column to public.gis_sync_logs.
--   2. Update scada-ingest-cron to */2 * * * * with 112s timeout
--      for the 95s MQTT capture window.
--   3. Update gis-sync-cron to 4 * * * * (after :00/:02 captures).
--   4. Schedule gis-sync-retry-cron (19,34,49 * * * *) to retry
--      only when an earlier sync in the current hour was incomplete
--      and a previously-offline station has new readings.
-- ============================================================

ALTER TABLE public.gis_sync_logs
  ADD COLUMN IF NOT EXISTS live_stations jsonb;

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname IN ('scada-ingest-cron', 'gis-sync-cron', 'gis-sync-retry-cron');

SELECT cron.schedule(
  'scada-ingest-cron',
  '*/2 * * * *',
  $$
  SELECT net.http_post(
    url                  := 'https://kpzlcjgopkyyioimihae.supabase.co/functions/v1/scada-ingest',
    headers              := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT cron_secret FROM public.gis_config ORDER BY created_at DESC LIMIT 1)
    ),
    body                 := '{}'::jsonb,
    timeout_milliseconds := 112000
  );
  $$
);

SELECT cron.schedule(
  'gis-sync-cron',
  '4 * * * *',
  $$
  SELECT net.http_post(
    url                  := 'https://kpzlcjgopkyyioimihae.supabase.co/functions/v1/gis-sync',
    headers              := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT cron_secret FROM public.gis_config ORDER BY created_at DESC LIMIT 1)
    ),
    body                 := '{}'::jsonb,
    timeout_milliseconds := 35000
  );
  $$
);

SELECT cron.schedule(
  'gis-sync-retry-cron',
  '19,34,49 * * * *',
  $$
  SELECT net.http_post(
    url                  := 'https://kpzlcjgopkyyioimihae.supabase.co/functions/v1/gis-sync',
    headers              := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (SELECT cron_secret FROM public.gis_config ORDER BY created_at DESC LIMIT 1)
    ),
    body                 := '{"mode":"retry_if_incomplete"}'::jsonb,
    timeout_milliseconds := 35000
  );
  $$
);
