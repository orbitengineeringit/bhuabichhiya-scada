-- Preserve the historian's section type in its indexed lookup. The JSON
-- station configuration stores section names as strings.
CREATE OR REPLACE FUNCTION public.scada_alert_bootstrap(station_tags jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  station record;
  station_section public.historian_logs.section%TYPE;
  seed jsonb;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('scada-alert-bootstrap'));
  INSERT INTO public.scada_alert_state(station_id) VALUES ('@site')
  ON CONFLICT (station_id) DO NOTHING;

  FOR station IN SELECT key, value FROM pg_catalog.jsonb_each(station_tags) LOOP
    IF EXISTS (SELECT 1 FROM public.scada_alert_state WHERE station_id = station.key) THEN
      CONTINUE;
    END IF;
    station_section := station.value->>'section';

    SELECT pg_catalog.jsonb_build_object(
      'lastActiveAt', EXTRACT(epoch FROM max(reading.timestamp)) * 1000,
      'readings', COALESCE(pg_catalog.jsonb_object_agg(tag.id, reading.value)
        FILTER (WHERE reading.value IS NOT NULL), '{}'::jsonb)
    ) INTO seed
    FROM pg_catalog.jsonb_array_elements_text(station.value->'tags') AS tag(id)
    LEFT JOIN LATERAL (
      SELECT h.timestamp, h.value
      FROM public.historian_logs h
      WHERE h.tag_id = tag.id AND h.section = station_section
        AND h.timestamp <= clock_timestamp()
      ORDER BY h.timestamp DESC
      LIMIT 1
    ) reading ON true;

    INSERT INTO public.scada_alert_state(station_id, history) VALUES (station.key, seed);
  END LOOP;
END;
$$;
