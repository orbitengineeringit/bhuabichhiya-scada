import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.13";
import {
  buildMonthlyArchiveCsv,
  getClosedArchiveMonths,
  gzipText,
  type ArchiveAggregateRow,
  type ArchiveAlarmRow,
  type ArchiveConsumptionRow,
  type ArchivePumpRow,
  type ArchiveRawRow,
} from "../_shared/coldArchiveFormat.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version, x-cron-key',
};

const EXPORT_INTERVAL_DAYS = 90;
const EXPORT_SETTLE_DAYS = 7;
const RAW_HOT_DAYS = 60;          // Keep 60 days of 5-min raw logs live in Postgres; archive older months as .csv.gz
const AGG_RETENTION_MONTHS = 36;  // Keep 3 years of hourly aggregates, pumps, consumption & alarms live in Postgres
const MIN_RAW_FLOOR_DAYS = 30;
const MAX_RAW_ROWS = 1_500_000;
const DB_SOFT_LIMIT_BYTES = 420 * 1024 * 1024;
const DB_EMERGENCY_LIMIT_BYTES = 460 * 1024 * 1024;
const PAGE_SIZE = 1000;

const READ_ONLY_USER_ACTIONS = new Set(['get_download_url', 'get_archive_url', 'list_archives']);

interface FilterChain<T> {
  gte: (col: string, val: string) => T;
  lt: (col: string, val: string) => T;
}

/**
 * Paginated fetch — reliably pulls ALL rows using Supabase's 1000-row limit.
 */
async function fetchAllPaginated<T>(
  supabase: SupabaseClient,
  table: string,
  select: string,
  filters: <Q extends FilterChain<Q>>(q: Q) => Q,
  orderCol: string
): Promise<T[]> {
  const results: T[] = [];
  let page = 0;
  let hasMore = true;

  while (hasMore) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    let query = supabase
      .from(table)
      .select(select)
      .order(orderCol, { ascending: true })
      .order('id', { ascending: true })
      .range(from, to);
    query = filters(query);
    const { data, error } = await query;

    if (error) throw new Error(`Paginated fetch error on ${table}: ${error.message}`);
    if (data && data.length > 0) {
      results.push(...(data as T[]));
      page++;
      hasMore = data.length === PAGE_SIZE;
    } else {
      hasMore = false;
    }
  }

  return results;
}

async function ensureExportsBucket(supabase: SupabaseClient): Promise<void> {
  const { data: buckets } = await supabase.storage.listBuckets();
  if (!buckets?.find((b) => b.id === 'data-exports')) {
    await supabase.storage.createBucket('data-exports', { public: false });
  }
}

async function deleteRawInWindow(
  supabase: SupabaseClient,
  startIso: string,
  endIso: string,
  maxRows = 200_000
): Promise<number> {
  let deleted = 0;
  const BATCH = 1000;
  while (deleted < maxRows) {
    const { data: toDelete, error: selErr } = await supabase
      .from('historian_logs')
      .select('id')
      .gte('timestamp', startIso)
      .lt('timestamp', endIso)
      .order('timestamp', { ascending: true })
      .limit(BATCH);
    if (selErr) throw new Error(`Select raw window failed: ${selErr.message}`);
    if (!toDelete || toDelete.length === 0) break;

    const ids = toDelete.map((r: { id: string }) => r.id);
    const { error: delErr } = await supabase.from('historian_logs').delete().in('id', ids);
    if (delErr) throw new Error(`Delete raw window failed: ${delErr.message}`);

    deleted += toDelete.length;
    if (toDelete.length < BATCH) break;
  }
  return deleted;
}

/**
 * Retrieves the shared cron secret for validating internal requests from pg_cron.
 */
async function getCronSecret(client: SupabaseClient): Promise<string | null> {
  const { data, error } = await client
    .from("gis_config")
    .select("cron_secret")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data?.cron_secret) {
    console.error("getCronSecret failed:", error?.message);
    return null;
  }
  return data.cron_secret as string;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let body: { action?: string; monthKey?: string; exportId?: string; filePath?: string } = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }
    const action = body.action || 'daily_check';

    // --- Authentication & Authorization ---
    // Allow: (a) internal pg_cron carrying x-cron-key,
    //        (b) any signed-in user for read-only archive/download URLs,
    //        (c) signed-in admin user for export/archive/cleanup mutations.
    const cronKey = req.headers.get("x-cron-key");
    const expectedCronKey = await getCronSecret(supabase);
    const isCron = !!cronKey && !!expectedCronKey && cronKey === expectedCronKey;

    if (!isCron) {
      const authHeader = req.headers.get('Authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });
      }

      const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
      });

      const { data: { user }, error: userError } = await userClient.auth.getUser();
      if (userError || !user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });
      }

      if (!READ_ONLY_USER_ACTIONS.has(action)) {
        const { data: isAdmin } = await userClient.rpc('has_role', { _user_id: user.id, _role: 'admin' });
        if (!isAdmin) {
          return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
      }
    }

    const results: { action: string; steps: Array<Record<string, unknown>>; archives?: unknown[]; downloadUrl?: string | null } = {
      action,
      steps: [],
    };

    // ===== STEP 1: Monthly Cold Archive (.csv.gz in Storage) BEFORE raw deletion =====
    if (action === 'daily_check' || action === 'archive_month') {
      const rawCutoffIso = new Date(Date.now() - RAW_HOT_DAYS * 24 * 60 * 60 * 1000).toISOString();

      // Determine earliest unarchived data across historian_logs and historian_aggregates
      const [{ data: oldestRawRow }, { data: oldestAggRow }] = await Promise.all([
        supabase.from('historian_logs').select('timestamp').order('timestamp', { ascending: true }).limit(1).maybeSingle(),
        supabase.from('historian_aggregates').select('bucket_start').order('bucket_start', { ascending: true }).limit(1).maybeSingle(),
      ]);

      const candidates = [oldestRawRow?.timestamp, oldestAggRow?.bucket_start].filter(Boolean) as string[];
      const earliestIso = candidates.length > 0
        ? candidates.sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0]
        : null;

      if (earliestIso) {
        const closedMonths = getClosedArchiveMonths(earliestIso, rawCutoffIso);
        const { data: existingMonthly } = await supabase
          .from('data_exports')
          .select('period_start, period_end, status')
          .eq('export_type', 'raw_monthly');

        const archivedKeys = new Set<string>(
          ((existingMonthly || []) as Array<{ period_start: string }>).map((r) =>
            new Date(r.period_start).toISOString().slice(0, 7)
          )
        );

        await ensureExportsBucket(supabase);
        const archivedNow: Array<Record<string, unknown>> = [];

        // Cap per-run archive work to 3 months so Edge Function never times out
        for (const win of closedMonths) {
          if (archivedKeys.has(win.monthKey) && action !== 'archive_month') continue;
          if (body.monthKey && body.monthKey !== win.monthKey) continue;
          if (archivedNow.length >= 3 && !body.monthKey) break;

          const startDateOnly = win.periodStart.split('T')[0];
          const endDateOnly = win.periodEnd.split('T')[0];

          const [rawLogs, aggregates, pumpAnalytics, consumption, alarms] = await Promise.all([
            fetchAllPaginated<ArchiveRawRow>(
              supabase,
              'historian_logs',
              'tag_id, section, value, timestamp',
              (q) => q.gte('timestamp', win.periodStart).lt('timestamp', win.periodEnd),
              'timestamp'
            ),
            fetchAllPaginated<ArchiveAggregateRow>(
              supabase,
              'historian_aggregates',
              'tag_id, section, bucket_start, avg_value, min_value, max_value, sample_count',
              (q) => q.gte('bucket_start', win.periodStart).lt('bucket_start', win.periodEnd),
              'bucket_start'
            ),
            fetchAllPaginated<ArchivePumpRow>(
              supabase,
              'pump_analytics',
              'pump_id, section, date, runtime_seconds, start_count',
              (q) => q.gte('date', startDateOnly).lt('date', endDateOnly),
              'date'
            ),
            fetchAllPaginated<ArchiveConsumptionRow>(
              supabase,
              'consumption_data',
              'section, date, hour, daily_consumption, hourly_consumption',
              (q) => q.gte('date', startDateOnly).lt('date', endDateOnly),
              'date'
            ),
            fetchAllPaginated<ArchiveAlarmRow>(
              supabase,
              'alarms',
              'tag_id, section, value, alarm_type, message, created_at',
              (q) => q.gte('created_at', win.periodStart).lt('created_at', win.periodEnd),
              'created_at'
            ),
          ]);

          const totalRecords =
            rawLogs.length + aggregates.length + pumpAnalytics.length + consumption.length + alarms.length;

          if (totalRecords === 0) continue;

          const csv = buildMonthlyArchiveCsv({ rawLogs, aggregates, pumpAnalytics, consumption, alarms });
          const gzipBytes = await gzipText(csv);
          const fileName = `archives/bhua_bicchiya_archive_${win.monthKey}.csv.gz`;

          const { error: upErr } = await supabase.storage
            .from('data-exports')
            .upload(fileName, gzipBytes, { contentType: 'application/gzip', upsert: true });
          if (upErr) throw new Error(`Archive upload failed (${win.monthKey}): ${upErr.message}`);

          const { data: existingRow } = await supabase
            .from('data_exports')
            .select('id')
            .eq('export_type', 'raw_monthly')
            .gte('period_start', win.periodStart)
            .lt('period_start', win.periodEnd)
            .maybeSingle();

          if (existingRow?.id) {
            const { error: updErr } = await supabase
              .from('data_exports')
              .update({
                file_path: fileName,
                record_count: totalRecords,
                compression: 'gzip',
                compressed_bytes: gzipBytes.byteLength,
                status: 'archived',
              })
              .eq('id', existingRow.id);
            if (updErr) throw new Error(`Archive record update failed (${win.monthKey}): ${updErr.message}`);
          } else {
            const { error: insErr } = await supabase.from('data_exports').insert({
              period_start: win.periodStart,
              period_end: win.periodEnd,
              file_path: fileName,
              record_count: totalRecords,
              export_type: 'raw_monthly',
              compression: 'gzip',
              compressed_bytes: gzipBytes.byteLength,
              status: 'archived',
              downloaded: true,
            });
            if (insErr) throw new Error(`Archive record insert failed (${win.monthKey}): ${insErr.message}`);
          }

          // Only AFTER verified upload + DB metadata record: delete raw logs from Postgres for this closed month
          let rawDeleted = 0;
          if (rawLogs.length > 0) {
            rawDeleted = await deleteRawInWindow(supabase, win.periodStart, win.periodEnd);
          }

          archivedNow.push({
            month: win.monthKey,
            records: totalRecords,
            rawArchived: rawLogs.length,
            rawDeleted,
            compressedBytes: gzipBytes.byteLength,
            fileName,
          });
        }

        results.steps.push({ step: 'archive_month', archived: archivedNow });
      } else {
        results.steps.push({ step: 'archive_month', archived: [] });
      }
    }

    // ===== STEP 2: Cleanup ONLY verified-archived raw historian_logs (>60d) + capacity guard =====
    if (action === 'daily_check' || action === 'cleanup_raw') {
      const cutoff = new Date(Date.now() - RAW_HOT_DAYS * 24 * 60 * 60 * 1000).toISOString();

      const { data: archivedWindows } = await supabase
        .from('data_exports')
        .select('period_start, period_end')
        .eq('export_type', 'raw_monthly')
        .in('status', ['archived', 'exported']);

      let totalDeleted = 0;
      for (const w of (archivedWindows || []) as Array<{ period_start: string; period_end: string }>) {
        const endIso = new Date(w.period_end).getTime() <= new Date(cutoff).getTime()
          ? w.period_end
          : cutoff;
        if (new Date(endIso).getTime() > new Date(w.period_start).getTime()) {
          totalDeleted += await deleteRawInWindow(supabase, w.period_start, endIso, 50_000);
        }
      }

      // Emergency capacity-aware trim ONLY if DB approaches 500 MB free-tier limit
      let capacityDeleted = 0;
      const { data: healthRows } = await supabase.rpc('get_storage_health');
      const health = (Array.isArray(healthRows) ? healthRows[0] : healthRows) as {
        db_bytes?: number;
        historian_live_rows?: number;
        historian_dead_rows?: number;
      } | null;
      if (health) {
        const dbBytes = Number(health.db_bytes || 0);
        const liveRows = Number(health.historian_live_rows || 0);
        const deadRows = Number(health.historian_dead_rows || 0);
        const overRowCap = liveRows > MAX_RAW_ROWS;
        const overSoftDbCap = dbBytes > DB_SOFT_LIMIT_BYTES && deadRows < 50_000;
        const overEmergencyDbCap = dbBytes > DB_EMERGENCY_LIMIT_BYTES;

        if (overRowCap || overSoftDbCap || overEmergencyDbCap) {
          const trimTarget = overRowCap ? Math.min(30_000, liveRows - MAX_RAW_ROWS + 10_000) : 25_000;
          const floorCutoff = overEmergencyDbCap
            ? new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
            : new Date(Date.now() - MIN_RAW_FLOOR_DAYS * 24 * 60 * 60 * 1000).toISOString();

          const BATCH = 1000;
          while (capacityDeleted < trimTarget) {
            const { data: oldest } = await supabase
              .from('historian_logs')
              .select('id')
              .lt('timestamp', floorCutoff)
              .order('timestamp', { ascending: true })
              .limit(BATCH);

            if (!oldest || oldest.length === 0) break;
            const ids = oldest.map((r: { id: string }) => r.id);
            const { error } = await supabase.from('historian_logs').delete().in('id', ids);
            if (error) { results.steps.push({ step: 'cleanup_raw_capacity', error: error.message }); break; }
            capacityDeleted += oldest.length;
            if (oldest.length < BATCH) break;
          }
        }
      }

      results.steps.push({
        step: 'cleanup_raw',
        deleted: totalDeleted,
        capacityDeleted,
        storageHealth: health || null,
      });
    }

    // ===== STEP 3: Quarterly 90-day summary report & email =====
    if (action === 'daily_check' || action === 'export') {
      const { data: lastExport, error: lastExportError } = await supabase
        .from('data_exports')
        .select('period_end')
        .eq('export_type', 'summary_quarterly')
        .eq('status', 'exported')
        .order('period_end', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lastExportError) throw new Error(`Failed to fetch last export: ${lastExportError.message}`);

      const now = new Date();
      const lastExportEnd = lastExport ? new Date(lastExport.period_end) : null;
      const shouldExport = !lastExportEnd ||
        (now.getTime() - lastExportEnd.getTime()) >= EXPORT_INTERVAL_DAYS * 24 * 60 * 60 * 1000;

      if (shouldExport || action === 'export') {
        const periodStart = lastExportEnd || new Date('2024-01-01');
        const periodEnd = new Date(now.getTime() - EXPORT_SETTLE_DAYS * 24 * 60 * 60 * 1000);

        if (periodEnd > periodStart) {
          const pStart = periodStart.toISOString();
          const pEnd = periodEnd.toISOString();

          const allAggregates = await fetchAllPaginated<ArchiveAggregateRow>(
            supabase,
            'historian_aggregates',
            'tag_id, section, bucket_start, avg_value, min_value, max_value, sample_count',
            (q) => q.gte('bucket_start', pStart).lt('bucket_start', pEnd),
            'bucket_start'
          );

          const allPumpAnalytics = await fetchAllPaginated<ArchivePumpRow>(
            supabase,
            'pump_analytics',
            'pump_id, section, date, runtime_seconds, start_count, total_runtime_seconds, total_start_count',
            (q) => q.gte('date', pStart.split('T')[0]).lt('date', pEnd.split('T')[0]),
            'date'
          );

          const allConsumption = await fetchAllPaginated<ArchiveConsumptionRow>(
            supabase,
            'consumption_data',
            'section, date, hour, daily_consumption, hourly_consumption, totalizer_start, totalizer_end',
            (q) => q.gte('date', pStart.split('T')[0]).lt('date', pEnd.split('T')[0]),
            'date'
          );

          const totalRecords = allAggregates.length + allPumpAnalytics.length + allConsumption.length;

          if (totalRecords > 0) {
            const csv = buildMonthlyArchiveCsv({
              aggregates: allAggregates,
              pumpAnalytics: allPumpAnalytics,
              consumption: allConsumption,
            });

            const startStr = periodStart.toISOString().split('T')[0];
            const endStr = periodEnd.toISOString().split('T')[0];
            const fileName = `bhua_bicchiya_scada_export_${startStr}_to_${endStr}.csv`;

            await ensureExportsBucket(supabase);

            const { error: uploadError } = await supabase.storage
              .from('data-exports')
              .upload(fileName, new Blob([csv], { type: 'text/csv' }), { contentType: 'text/csv', upsert: true });

            if (uploadError) throw uploadError;

            const { data: signedUrlData } = await supabase.storage
              .from('data-exports')
              .createSignedUrl(fileName, 30 * 24 * 60 * 60);

            const downloadUrl = signedUrlData?.signedUrl || '';

            const { data: exportRecord, error: exportInsertError } = await supabase
              .from('data_exports')
              .insert({
                period_start: periodStart.toISOString(),
                period_end: periodEnd.toISOString(),
                file_path: fileName,
                record_count: totalRecords,
                export_type: 'summary_quarterly',
                compression: 'none',
                status: 'exported',
              })
              .select('id')
              .single();

            if (exportInsertError) {
              if (exportInsertError.code === '23505') {
                results.steps.push({ step: 'export', message: 'Quarterly period already exported' });
              } else {
                throw new Error(`Failed to record data_exports row: ${exportInsertError.message}`);
              }
            } else {
              const { data: plantConfig } = await supabase.from('plant_config').select('plant_name').limit(1).maybeSingle();
              const { data: recipientRows } = await supabase
                .from('notification_recipients')
                .select('email')
                .eq('scope', 'export');
              const emails: string[] = ((recipientRows || []) as Array<{ email: string }>).map((r) => r.email);
              const plantName = (plantConfig as { plant_name?: string } | null)?.plant_name || 'Bhua Bicchiya SCADA';

              const smtpUser = Deno.env.get('SMTP_USER');
              const smtpPass = Deno.env.get('SMTP_PASSWORD');
              let emailSent = false;

              if (smtpUser && smtpPass && emails.length > 0 && downloadUrl) {
                const transporter = nodemailer.createTransport({
                  host: 'smtp.gmail.com',
                  port: 465,
                  secure: true,
                  auth: { user: smtpUser, pass: smtpPass },
                });

                const mailOptions = {
                  from: `"${plantName}" <${smtpUser}>`,
                  to: emails.slice(0, 10).join(', '),
                  subject: `📊 ${plantName} - Data Export (${startStr} to ${endStr})`,
                  html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
                    <body style="margin:0;padding:0;font-family:'Segoe UI',sans-serif;background:#f3f4f6;">
                      <div style="max-width:600px;margin:0 auto;background:#fff;box-shadow:0 4px 6px rgba(0,0,0,0.1);border-radius:8px;overflow:hidden;margin-top:20px;">
                        <div style="background:linear-gradient(135deg,#1e40af,#3b82f6);color:white;padding:35px 25px;text-align:center;">
                          <h1 style="margin:0 0 10px;font-size:24px;font-weight:700;">📊 Data Export Report</h1>
                          <p style="margin:0;font-size:16px;opacity:0.9;">${plantName}</p>
                        </div>
                        <div style="padding:25px;color:#374151;">
                          <h3 style="margin-top:0;color:#1e40af;font-size:18px;">Export Details</h3>
                          <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
                            <tr>
                              <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;font-weight:600;color:#4b5563;">Period</td>
                              <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:right;">${startStr} to ${endStr}</td>
                            </tr>
                            <tr>
                              <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;font-weight:600;color:#4b5563;">Total Records</td>
                              <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;">${totalRecords.toLocaleString()}</td>
                            </tr>
                          </table>
                          <ul style="margin:10px 0 25px;padding-left:20px;font-size:14px;color:#6b7280;line-height:1.6;">
                            <li>Sensor Aggregates: ${allAggregates.length.toLocaleString()}</li>
                            <li>Pump Analytics: ${allPumpAnalytics.length.toLocaleString()}</li>
                            <li>Consumption Data: ${allConsumption.length.toLocaleString()}</li>
                          </ul>
                          <div style="margin:30px 0;text-align:center;">
                            <a href="${downloadUrl}" style="display:inline-block;padding:14px 30px;background:linear-gradient(135deg,#1e40af,#3b82f6);color:white;text-decoration:none;border-radius:8px;font-weight:600;box-shadow:0 2px 4px rgba(59,130,246,0.3);">⬇️ Download CSV Report</a>
                          </div>
                          <p style="font-size:12px;color:#9ca3af;text-align:center;">This download link is valid for 30 days.</p>
                        </div>
                        <div style="background:#1f2937;color:#9ca3af;padding:20px 25px;text-align:center;font-size:12px;">
                          <p style="margin:0 0 5px;color:#ffffff;font-weight:600;">${plantName}</p>
                          <p style="margin:0;">Powered by Orbit Engineering Group</p>
                          <p style="margin:10px 0 0;font-size:11px;opacity:0.6;">Automated email. Please do not reply.</p>
                        </div>
                      </div>
                    </body></html>`,
                };

                try {
                  const info = await transporter.sendMail(mailOptions);
                  console.log('[export] Email sent via SMTP:', info.messageId);
                  emailSent = true;
                  if (exportRecord?.id) {
                    await supabase.from('data_exports').update({ email_sent: true }).eq('id', exportRecord.id);
                  }
                } catch (mailErr) {
                  console.error('[export] SMTP send failed:', mailErr);
                }
              }

              results.steps.push({
                step: 'export',
                records: totalRecords,
                aggregates: allAggregates.length,
                pumpAnalytics: allPumpAnalytics.length,
                consumption: allConsumption.length,
                fileName,
                emailSent,
              });
            }
          } else {
            results.steps.push({ step: 'export', message: 'No data to export in this period' });
          }
        } else {
          results.steps.push({ step: 'export', message: 'Period end before start — skipping' });
        }
      } else {
        results.steps.push({ step: 'export', message: 'Not due yet' });
      }
    }

    // ===== STEP 4: Rolling Postgres cleanup (>36 months, ONLY if archived in Storage) =====
    if (action === 'daily_check' || action === 'cleanup_expired') {
      try {
        const now = new Date();
        const startOfCurrentMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const cutoffDate = new Date(startOfCurrentMonth);
        cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - AGG_RETENTION_MONTHS);
        const cutoffStr = cutoffDate.toISOString();

        const { data: archivedWindows } = await supabase
          .from('data_exports')
          .select('period_start, period_end')
          .eq('export_type', 'raw_monthly')
          .eq('status', 'archived')
          .lte('period_end', cutoffStr);

        let cleanedWindows = 0;
        for (const w of (archivedWindows || []) as Array<{ period_start: string; period_end: string }>) {
          const wStartDate = w.period_start.split('T')[0];
          const wEndDate = w.period_end.split('T')[0];

          const { error: aggErr } = await supabase
            .from('historian_aggregates')
            .delete()
            .gte('bucket_start', w.period_start)
            .lt('bucket_start', w.period_end);
          if (aggErr) throw aggErr;

          const { error: alarmErr } = await supabase
            .from('alarms')
            .delete()
            .gte('created_at', w.period_start)
            .lt('created_at', w.period_end);
          if (alarmErr) throw alarmErr;

          const { error: pumpErr } = await supabase
            .from('pump_analytics')
            .delete()
            .gte('date', wStartDate)
            .lt('date', wEndDate);
          if (pumpErr) throw pumpErr;

          const { error: consErr } = await supabase
            .from('consumption_data')
            .delete()
            .gte('date', wStartDate)
            .lt('date', wEndDate);
          if (consErr) throw consErr;

          cleanedWindows++;
        }

        results.steps.push({
          step: 'cleanup_expired',
          cutoff: cutoffStr,
          cleanedWindows,
          status: 'success',
          message: `Verified archived windows older than ${AGG_RETENTION_MONTHS} months pruned from Postgres`,
        });
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error('[cleanup] 36-month rolling cleanup failed:', errMsg);
        results.steps.push({
          step: 'cleanup_expired',
          status: 'failed',
          error: errMsg,
        });
      }
    }

    // ===== Action: mark_downloaded =====
    if (action === 'mark_downloaded' && body.exportId) {
      const { data: exportRecord } = await supabase
        .from('data_exports')
        .select('id')
        .eq('id', body.exportId)
        .maybeSingle();
      if (!exportRecord) {
        return new Response(JSON.stringify({ error: 'Export not found' }), { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      await supabase.from('data_exports').update({ downloaded: true }).eq('id', body.exportId);
      results.steps.push({ step: 'mark_downloaded', exportId: body.exportId });
    }

    // ===== Action: list_archives (authenticated read-only) =====
    if (action === 'list_archives') {
      const { data: archives, error: listErr } = await supabase
        .from('data_exports')
        .select('id, period_start, period_end, file_path, record_count, compressed_bytes, compression, export_type, status, created_at')
        .order('period_start', { ascending: false })
        .limit(120);
      if (listErr) throw listErr;
      results.archives = archives || [];
    }

    // ===== Action: get_download_url / get_archive_url (authenticated read-only) =====
    if ((action === 'get_download_url' || action === 'get_archive_url') && body.filePath) {
      const { data: exportRecord } = await supabase
        .from('data_exports')
        .select('file_path')
        .eq('file_path', body.filePath)
        .maybeSingle();
      if (!exportRecord) {
        return new Response(JSON.stringify({ error: 'File not found' }), { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      const { data: signedUrlData } = await supabase.storage.from('data-exports').createSignedUrl(body.filePath, 24 * 60 * 60);
      results.downloadUrl = signedUrlData?.signedUrl || null;
    }

    return new Response(JSON.stringify({ success: true, ...results }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[export-historian-data] Internal error:', message);
    return new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
});
