import React, { memo, useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useScada } from '@/contexts/ScadaContext';
import { ConnectionState, getTagConnection } from '@/hooks/useTagConnection';
import { summarizeTagGroup } from '@/components/tagFreshness';
import { ShieldCheck, Wifi, Activity, Zap, Gauge, BarChart3 } from 'lucide-react';

interface SystemHealthCardProps {
  section: 'intake' | 'wtp';
}

/**
 * System Health Card — Uses getTagConnection(t) !== 'no-data' with a 1s tick
 * and excludes notInstalled tags to determine which sensors are genuinely online vs offline.
 */

const SystemHealthCard: React.FC<SystemHealthCardProps> = memo(({ section }) => {
  const { intakeTags, wtpTags } = useScada();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setTick(t => (t + 1) % 1_000_000), 1000);
    return () => clearInterval(id);
  }, []);

  const tags = section === 'intake' ? intakeTags : wtpTags;
  const installedTags = useMemo(() => tags.filter(t => !t.notInstalled), [tags]);
  const freshness = summarizeTagGroup(installedTags);

  const analog = installedTags.filter(t => t.sensorType === 'analog');
  const digital = installedTags.filter(t => t.sensorType === 'digital');
  const totalizer = installedTags.filter(t => t.sensorType === 'totalizer');

  const isOnline = (t: typeof installedTags[0]) => getTagConnection(t) !== 'no-data';

  const onlineAnalog = analog.filter(isOnline);
  const onlineDigital = digital.filter(isOnline);
  const onlineTotalizer = totalizer.filter(isOnline);
  const totalOnline = onlineAnalog.length + onlineDigital.length + onlineTotalizer.length;
  const runningPumps = digital.filter(t => t.value > 0.5 && isOnline(t));

  const ptTags = installedTags.filter(t => t.instrumentType === 'pt');
  const flowTag = installedTags.find(t => t.instrumentType === 'flow');
  const ltTags = installedTags.filter(t => t.instrumentType === 'lt');
  const kwTag = installedTags.find(t => t.instrumentType === 'kw');
  const phTag = installedTags.find(t => t.instrumentType === 'ph');
  const taTag = installedTags.find(t => t.instrumentType === 'turbidity');
  const clTag = installedTags.find(t => t.instrumentType === 'chlorine');

  const stats = {
    total: installedTags.length,
    analogCount: analog.length,
    digitalCount: digital.length,
    totalizerCount: totalizer.length,
    totalOnline,
    onlineAnalog: onlineAnalog.length,
    onlineDigital: onlineDigital.length,
    onlineTotalizer: onlineTotalizer.length,
    runningPumps: runningPumps.length,
    totalPumps: digital.length,
    ptTags,
    flowTag,
    ltTags,
    kwTag,
    phTag,
    taTag,
    clTag,
  };

  const healthPct = stats.total > 0 ? (stats.totalOnline / stats.total) * 100 : 0;
  const healthColor = healthPct >= 75 ? 'success' : healthPct >= 40 ? 'warning' : 'destructive';

  // Build sensor rows for the bar chart
  const sensorRows: { label: string; value: number; max: number; unit: string; color: string; online: boolean; conn: ConnectionState }[] = [];

  stats.ptTags.forEach(pt => {
    const conn = getTagConnection(pt);
    sensorRows.push({ label: pt.label.replace(' (PT)', ''), value: pt.value, max: pt.max || 10, unit: pt.unit || 'Bar', color: 'hsl(var(--primary))', online: conn !== 'no-data', conn });
  });

  stats.ltTags.forEach(lt => {
    const conn = getTagConnection(lt);
    const ltUnit = lt.unit === 'Meter' ? 'm' : (lt.unit || '%');
    const ltMax = lt.max || 100;
    sensorRows.push({ label: lt.label.replace(' (LT)', ''), value: lt.value, max: ltMax, unit: ltUnit, color: 'hsl(var(--accent))', online: conn !== 'no-data', conn });
  });

  if (stats.flowTag) {
    const conn = getTagConnection(stats.flowTag);
    sensorRows.push({ label: 'Flow', value: stats.flowTag.value, max: stats.flowTag.max || 200, unit: stats.flowTag.unit || 'm³/hr', color: 'hsl(var(--success))', online: conn !== 'no-data', conn });
  }

  if (stats.kwTag) {
    const conn = getTagConnection(stats.kwTag);
    sensorRows.push({ label: 'Energy', value: stats.kwTag.value, max: stats.kwTag.max || 100, unit: stats.kwTag.unit || 'kW', color: 'hsl(38, 92%, 50%)', online: conn !== 'no-data', conn });
  }

  if (stats.phTag) {
    const conn = getTagConnection(stats.phTag);
    sensorRows.push({ label: 'pH', value: stats.phTag.value, max: 14, unit: 'pH', color: 'hsl(142, 71%, 45%)', online: conn !== 'no-data', conn });
  }
  if (stats.taTag) {
    const conn = getTagConnection(stats.taTag);
    sensorRows.push({ label: 'Turbidity', value: stats.taTag.value, max: 100, unit: 'NTU', color: 'hsl(38, 92%, 50%)', online: conn !== 'no-data', conn });
  }
  if (stats.clTag) {
    const conn = getTagConnection(stats.clTag);
    sensorRows.push({ label: 'Chlorine', value: stats.clTag.value, max: 5, unit: 'mg/L', color: 'hsl(199, 89%, 48%)', online: conn !== 'no-data', conn });
  }

  return (
    <Card className="opacity-0 animate-fade-in relative overflow-hidden border-primary/20" style={{ animationDelay: '500ms' }}>
      <div className="absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-transparent via-primary/60 to-transparent" />

      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <div className={`p-1.5 rounded-lg bg-${healthColor}/10 ring-1 ring-${healthColor}/20 shrink-0`}>
            <ShieldCheck className={`h-4 w-4 text-${healthColor}`} />
          </div>
          <span className="truncate font-bold text-sm">System Health</span>
          <span className="text-[10px] font-semibold text-muted-foreground ml-auto px-2 py-0.5 rounded-full bg-muted/80 ring-1 ring-border/50 shrink-0">
            {section.toUpperCase()}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0">
        <div className="space-y-4">
          {/* ===== HEALTH + PUMPS ===== */}
          <div className="grid grid-cols-2 gap-3">
            {/* Online status */}
            <div className={`rounded-xl p-3 text-center relative overflow-hidden border transition-colors bg-gradient-to-br from-${healthColor}/8 to-transparent border-${healthColor}/15`}>
              <div className="flex items-center justify-center gap-1 mb-1">
                <Activity className={`h-3 w-3 text-${healthColor}`} />
                <span className={`text-[10px] text-${healthColor}/80 uppercase tracking-wider font-bold`}>Status</span>
              </div>
              <div className={`text-2xl font-mono font-bold text-${healthColor} tabular-nums leading-none`}>
                {healthPct.toFixed(0)}%
              </div>
              <div className="text-[10px] text-muted-foreground mt-0.5 font-medium">
                {stats.totalOnline}/{stats.total}{' '}
                {freshness.isStale ? 'Stale' : freshness.isZeroOnly ? 'Zero' : 'Online'}
              </div>
            </div>

            {/* Pump status */}
            <div className={`rounded-xl p-3 text-center relative overflow-hidden border transition-colors ${
              stats.runningPumps > 0
                ? 'bg-gradient-to-br from-success/8 to-transparent border-success/20'
                : 'bg-gradient-to-br from-muted/30 to-transparent border-border/50'
            }`}>
              <div className="flex items-center justify-center gap-1 mb-1">
                <Zap className={`h-3 w-3 ${stats.runningPumps > 0 ? 'text-success' : 'text-muted-foreground'}`} />
                <span className={`text-[10px] uppercase tracking-wider font-bold ${
                  stats.runningPumps > 0 ? 'text-success/80' : 'text-muted-foreground'
                }`}>Pumps</span>
              </div>
              <div className={`text-2xl font-mono font-bold tabular-nums leading-none ${
                stats.runningPumps > 0 ? 'text-success' : 'text-foreground'
              }`}>
                {stats.runningPumps}/{stats.totalPumps}
              </div>
              <div className="text-[10px] text-muted-foreground mt-0.5 font-medium">
                {section === 'intake' ? 'VT Pumps' : 'HT Pumps'}
              </div>
            </div>
          </div>

          {/* ===== LIVE SENSOR READINGS ===== */}
          <div className="border-t border-border/50 pt-3">
            <div className="text-[10px] text-muted-foreground mb-2 flex items-center gap-1.5 uppercase tracking-wider font-bold">
              <Gauge className="h-3 w-3" />
              Live Readings
            </div>
            <div className="space-y-2">
              {sensorRows.map((row, i) => {
                const pct = row.online && row.max > 0 ? Math.min(Math.max((row.value / row.max) * 100, 0), 100) : 0;
                const dotCls =
                  row.conn === 'connected'
                    ? 'bg-success'
                    : row.conn === 'inactive'
                      ? 'bg-sky-500'
                      : row.conn === 'stale'
                        ? 'bg-amber-500'
                        : 'bg-muted-foreground/30';
                return (
                  <div key={i} className="flex items-center gap-2">
                    <div className="flex items-center gap-1 w-[70px] shrink-0">
                      <div className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
                      <span className="text-[9px] font-bold text-muted-foreground truncate">{row.label}</span>
                    </div>
                    <div className="flex-1 h-2 bg-muted/30 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-500"
                        style={{
                          width: row.online ? `${Math.max(pct, 1)}%` : '0%',
                          backgroundColor: row.conn === 'stale' ? 'rgb(245 158 11)' : row.online ? row.color : 'hsl(var(--muted-foreground) / 0.2)',
                        }}
                      />
                    </div>
                    <span className={`text-[9px] font-mono font-bold tabular-nums w-[58px] text-right shrink-0 ${row.conn === 'stale' ? 'text-amber-500' : 'text-foreground'}`}>
                      {row.online ? (
                        <>
                          {row.value.toFixed(1)} <span className="text-muted-foreground text-[8px]">{row.unit}</span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">--</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* ===== CONNECTIVITY ===== */}
          <div className="border-t border-border/50 pt-3">
            <div className="text-[10px] text-muted-foreground mb-2 flex items-center gap-1.5 uppercase tracking-wider font-bold">
              <BarChart3 className="h-3 w-3" />
              Connectivity
            </div>
            <div className="grid grid-cols-3 gap-2">
              {[
                { label: 'Analog', online: stats.onlineAnalog, total: stats.analogCount, icon: Wifi },
                { label: 'Digital', online: stats.onlineDigital, total: stats.digitalCount, icon: Activity },
                { label: 'Total', online: stats.totalOnline, total: stats.total, icon: Gauge },
              ].map((item) => {
                const allUp = item.online === item.total && item.total > 0;
                return (
                  <div key={item.label} className={`rounded-lg p-2 text-center border transition-colors ${
                    allUp ? 'bg-success/5 border-success/12' : item.online > 0 ? 'bg-primary/5 border-primary/12' : 'bg-muted/30 border-border/50'
                  }`}>
                    <item.icon className={`h-3 w-3 mx-auto mb-0.5 ${allUp ? 'text-success' : item.online > 0 ? 'text-primary' : 'text-muted-foreground'}`} />
                    <div className="text-[9px] text-muted-foreground uppercase tracking-wider font-bold">{item.label}</div>
                    <div className={`text-sm font-mono font-bold tabular-nums ${allUp ? 'text-success' : 'text-foreground'}`}>
                      {item.online}/{item.total}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
});

SystemHealthCard.displayName = 'SystemHealthCard';
export default SystemHealthCard;
