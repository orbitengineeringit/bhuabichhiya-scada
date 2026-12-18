import { supabase } from '@/integrations/supabase/client';
import type { AssetFilter } from '@/components/GlobalFilterBar';

export interface ColdArchiveRow {
  id: string;
  tag_id: string;
  section: string;
  value: number | null;
  timestamp: string;
  kind: 'Raw' | 'Aggregate';
}

interface ArchiveMetadataRow {
  id: string;
  period_start: string;
  period_end: string;
  file_path: string | null;
  compression: string | null;
}

// Session-scoped cache keyed by file_path so pagination/modal reopening never re-downloads .csv.gz
const parsedArchiveCache = new Map<string, ColdArchiveRow[]>();

export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/**
 * Parse unified monthly archive CSV into Raw + Aggregate time-series rows.
 * If a month archive contains Raw rows, those are preferred; Aggregate rows are
 * kept separately so callers can fall back when Raw is absent.
 */
export function parseColdArchiveCsv(csvText: string, archiveId: string): ColdArchiveRow[] {
  const lines = csvText.split(/\r?\n/);
  const rawRows: ColdArchiveRow[] = [];
  const aggRows: ColdArchiveRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = parseCsvLine(line);
    const kind = cols[0];
    if (kind !== 'Raw' && kind !== 'Aggregate') continue;

    const timestamp = cols[1];
    const section = cols[2];
    const tagId = cols[3];
    if (!timestamp || !section || !tagId) continue;

    const rawValStr = kind === 'Raw' ? cols[4] : cols[7]; // Value for Raw, Avg for Aggregate
    const parsedVal = rawValStr !== '' && rawValStr !== undefined ? Number(rawValStr) : NaN;
    const value = Number.isFinite(parsedVal) ? parsedVal : null;

    const row: ColdArchiveRow = {
      id: `archive-${archiveId}-${i}`,
      tag_id: tagId,
      section,
      value,
      timestamp,
      kind,
    };
    if (kind === 'Raw') rawRows.push(row);
    else aggRows.push(row);
  }

  return rawRows.length > 0 ? rawRows : aggRows;
}

export async function fetchAndDecompressArchiveText(
  signedUrl: string,
  compression?: string | null
): Promise<string> {
  const resp = await fetch(signedUrl);
  if (!resp.ok) {
    throw new Error(`Archive download failed (HTTP ${resp.status})`);
  }

  const isGzip = compression === 'gzip' || signedUrl.includes('.csv.gz');
  if (!isGzip) {
    return await resp.text();
  }

  if (typeof DecompressionStream === 'undefined' || !resp.body) {
    return await resp.text();
  }

  const decompressed = resp.body.pipeThrough(new DecompressionStream('gzip'));
  return await new Response(decompressed).text();
}

export function matchesAssetFilters(
  row: { section: string; tag_id: string },
  assets: AssetFilter[]
): boolean {
  if (!assets || assets.includes('all')) return true;
  const sec = row.section.toLowerCase();
  if (assets.includes('intake') && sec === 'intake') return true;
  if (assets.includes('wtp') && sec === 'wtp') return true;
  for (const asset of assets) {
    if (asset.startsWith('oht-') && sec === 'oht') {
      const num = asset.split('-')[1];
      if (num && row.tag_id.startsWith(`OHT${num}-`)) return true;
    }
  }
  return false;
}

export async function fetchColdArchiveSeries(params: {
  startIso: string;
  endIso: string;
  assets?: AssetFilter[];
  tagId?: string;
  section?: string;
  ascending?: boolean;
}): Promise<ColdArchiveRow[]> {
  const { startIso, endIso, assets, tagId, section, ascending = false } = params;

  const { data: metaRows, error: metaErr } = await supabase
    .from('data_exports')
    .select('id, period_start, period_end, file_path, compression')
    .eq('export_type', 'raw_monthly')
    .in('status', ['archived', 'exported'])
    .lt('period_start', endIso)
    .gt('period_end', startIso)
    .order('period_start', { ascending });

  if (metaErr || !metaRows || metaRows.length === 0) return [];

  const startMs = new Date(startIso).getTime();
  const endMs = new Date(endIso).getTime();
  const collected: ColdArchiveRow[] = [];

  for (const meta of metaRows as ArchiveMetadataRow[]) {
    if (!meta.file_path) continue;

    let rows = parsedArchiveCache.get(meta.file_path);
    if (!rows) {
      const { data: urlRes, error: urlErr } = await supabase.functions.invoke('export-historian-data', {
        body: { action: 'get_archive_url', filePath: meta.file_path },
      });
      if (urlErr || !urlRes?.downloadUrl) continue;

      const text = await fetchAndDecompressArchiveText(urlRes.downloadUrl, meta.compression);
      rows = parseColdArchiveCsv(text, meta.id);
      parsedArchiveCache.set(meta.file_path, rows);
    }

    for (const row of rows) {
      const ts = new Date(row.timestamp).getTime();
      if (!Number.isFinite(ts) || ts < startMs || ts > endMs) continue;
      if (tagId && row.tag_id !== tagId) continue;
      if (section && row.section !== section) continue;
      if (assets && !matchesAssetFilters(row, assets)) continue;
      collected.push(row);
    }
  }

  collected.sort((a, b) => {
    const diff = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
    return ascending ? diff : -diff;
  });

  return collected;
}
