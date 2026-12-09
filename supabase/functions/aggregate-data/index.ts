import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

    // Service-role client for all DB operations
    const supabase = createClient(supabaseUrl, supabaseKey);

    // ----------------------------------------------------------------
    // Auth path 1: x-cron-key (for pg_cron scheduled calls)
    // ----------------------------------------------------------------
    const cronKey = req.headers.get('x-cron-key');
    let calledByCron = false;
    if (cronKey) {
      const { data: cfgRow } = await supabase
        .from('gis_config')
        .select('cron_secret')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (cronKey !== cfgRow?.cron_secret) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      calledByCron = true;
    } else {
      // ----------------------------------------------------------------
      // Auth path 2: Bearer JWT (for manual admin UI calls)
      // ----------------------------------------------------------------
      const authHeader = req.headers.get('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
      });

      const { data: { user }, error: userError } = await userClient.auth.getUser();
      if (userError || !user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Admin role check
      const { data: isAdmin } = await userClient.rpc('has_role', { _user_id: user.id, _role: 'admin' });
      if (!isAdmin) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ----------------------------------------------------------------
    // Determine the bucket to aggregate
    // ----------------------------------------------------------------
    const now = new Date();
    const bucketStart = new Date(now);

    if (calledByCron) {
      // When called by pg_cron (at HH:02), aggregate the PREVIOUS complete hour.
      // e.g., at 14:02 → aggregate bucket 13:00–14:00 (full, closed bucket).
      bucketStart.setHours(now.getHours() - 1, 0, 0, 0);
    } else {
      // When triggered manually, aggregate the current incomplete hour.
      bucketStart.setMinutes(0, 0, 0);
    }

    const bucketEnd = new Date(bucketStart);
    bucketEnd.setHours(bucketEnd.getHours() + 1);

    console.log(`[aggregate-data] Aggregating bucket: ${bucketStart.toISOString()} → ${bucketEnd.toISOString()} (calledByCron=${calledByCron})`);

    // ----------------------------------------------------------------
    // Fetch active tag configs
    // ----------------------------------------------------------------
    const { data: tagConfigs, error: tcError } = await supabase
      .from('tag_config')
      .select('id, tag_id, section')
      .eq('is_active', true);

    if (tcError) throw tcError;

    let aggregatedCount = 0;
    const errors: Array<{ tag_id: string; section: string; error: string }> = [];

    // ----------------------------------------------------------------
    // Fetch all historian_logs for the bucket (paginated, no 1000-row cap)
    // ----------------------------------------------------------------
    const bucketStartIso = bucketStart.toISOString();
    const bucketEndIso = bucketEnd.toISOString();
    const PAGE_SIZE = 1000;

    const valuesByConfigId = new Map<string, number[]>();
    const valuesByTagSection = new Map<string, number[]>();

    let page = 0;
    let hasMore = true;
    while (hasMore) {
      const from = page * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;
      const { data: logs, error: logsError } = await supabase
        .from('historian_logs')
        .select('tag_config_id, tag_id, section, value')
        .gte('timestamp', bucketStartIso)
        .lt('timestamp', bucketEndIso)
        .order('timestamp', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to);

      if (logsError) throw logsError;

      const batch = logs ?? [];
      for (const row of batch) {
        // Filter out null/empty/non-finite values BEFORE Number() so null never becomes 0
        if (row.value === null || row.value === undefined || row.value === '') continue;
        const val = Number(row.value);
        if (!Number.isFinite(val)) continue;

        if (row.tag_config_id) {
          let list = valuesByConfigId.get(row.tag_config_id);
          if (!list) {
            list = [];
            valuesByConfigId.set(row.tag_config_id, list);
          }
          list.push(val);
        } else {
          // Fall back to (tag_id, section) for older rows with null tag_config_id
          const key = `${row.tag_id}\0${row.section}`;
          let list = valuesByTagSection.get(key);
          if (!list) {
            list = [];
            valuesByTagSection.set(key, list);
          }
          list.push(val);
        }
      }

      page++;
      hasMore = batch.length === PAGE_SIZE;
    }

    // ----------------------------------------------------------------
    // Process each active tag: compute avg/min/max and upsert
    // ----------------------------------------------------------------
    for (const tc of tagConfigs || []) {
      const byId = valuesByConfigId.get(tc.id) ?? [];
      const byFallback = valuesByTagSection.get(`${tc.tag_id}\0${tc.section}`) ?? [];
      const values = byFallback.length === 0 ? byId : byId.concat(byFallback);

      if (values.length === 0) continue;

      let sum = 0;
      let min = Infinity;
      let max = -Infinity;
      for (const v of values) {
        sum += v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      const avg = sum / values.length;

      const { error: upsertError } = await supabase
        .from('historian_aggregates')
        .upsert({
          tag_config_id: tc.id,
          tag_id: tc.tag_id,
          section: tc.section,
          bucket_start: bucketStartIso,
          bucket_size: '1h',
          avg_value: parseFloat(avg.toFixed(4)),
          min_value: parseFloat(min.toFixed(4)),
          max_value: parseFloat(max.toFixed(4)),
          sample_count: values.length,
        }, { onConflict: 'tag_config_id,bucket_start,bucket_size', ignoreDuplicates: false });

      if (upsertError) {
        console.error(`[aggregate-data] Upsert failed for ${tc.tag_id} (${tc.section}):`, upsertError.message);
        errors.push({ tag_id: tc.tag_id, section: tc.section, error: upsertError.message });
      } else {
        aggregatedCount++;
      }
    }

    return new Response(
      JSON.stringify({
        success: errors.length === 0,
        aggregated: aggregatedCount,
        failed: errors.length,
        ...(errors.length > 0 ? { errors } : {}),
        bucket: bucketStartIso,
        bucket_end: bucketEndIso,
      }),
      {
        status: errors.length > 0 && aggregatedCount === 0 ? 500 : 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[aggregate-data] Internal error:', message);
    return new Response(
      JSON.stringify({ error: 'Internal server error', detail: message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
