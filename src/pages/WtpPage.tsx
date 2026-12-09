import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useScada, TagData } from '@/contexts/ScadaContext';
import StatusBar from '@/components/StatusBar';
import InstrumentCard from '@/components/InstrumentCard';
import SortableCardGrid, { SortableItem } from '@/components/SortableCardGrid';
import SortableSectionList from '@/components/SortableSectionList';
import { WTP_SENSORS } from '@/config/buaBicchiyaSensors';
import { BarChart2, LayoutGrid, Activity, TrendingUp, Bell, Wifi, WifiOff, CircleSlash, AlertTriangle } from 'lucide-react';
import WtpIcon from '@/components/icons/WtpIcon';
import CombinedPtGauge from '@/components/instruments/CombinedPtGauge';
import SensorTrendModal from '@/components/SensorTrendModal';
import AlarmSettingsModal, { AlarmSettings } from '@/components/AlarmSettingsModal';
import { Button } from '@/components/ui/button';
import WtpProcessSimulation from '@/components/WtpProcessSimulation';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTagConnection, isTagLive, ConnectionState } from '@/hooks/useTagConnection';

const formatLastTimestamp = (date: Date): string =>
  new Date(date).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

const formatRelativeAge = (date?: Date): string => {
  if (!date) return '';
  const secs = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
};

/** WTP Combined PT Card */
const WtpCombinedPtCard: React.FC<{
  combinedId: string; label: string; pt1Id: string; pt2Id: string;
  pump1Id: string; pump2Id: string; tags: TagData[];
}> = ({ combinedId, label, pt1Id, pt2Id, tags }) => {
  const { updateTagAlarmSettings } = useScada();
  const [showTrend, setShowTrend] = useState(false);
  const [showAlarm, setShowAlarm] = useState(false);

  const findTag = (id: string) => tags.find((t) => t.id === id);
  const canonicalTag = findTag(combinedId);
  const pt1Tag = findTag(pt1Id);
  const pt2Tag = findTag(pt2Id);

  const canonicalConn = useTagConnection(canonicalTag);
  const pt1Conn = useTagConnection(pt1Tag);
  const pt2Conn = useTagConnection(pt2Tag);

  const canonicalLive = isTagLive(canonicalTag);
  const pt1Live = isTagLive(pt1Tag);
  const pt2Live = isTagLive(pt2Tag);

  const pt1Val = pt1Live ? (pt1Tag?.value ?? 0) : 0;
  const pt2Val = pt2Live ? (pt2Tag?.value ?? 0) : 0;
  const pump1Running = pt1Live && pt1Val > 1.5;
  const pump2Running = pt2Live && pt2Val > 1.5;

  const fallbackPtValue = useMemo(() => {
    if (pump1Running && pump2Running) return (pt1Val + pt2Val) / 2;
    if (pump1Running) return pt1Val;
    if (pump2Running) return pt2Val;
    if (pt1Live && pt2Live) return (pt1Val + pt2Val) / 2;
    if (pt1Live) return pt1Val;
    if (pt2Live) return pt2Val;
    return 0;
  }, [pump1Running, pump2Running, pt1Val, pt2Val, pt1Live, pt2Live]);

  const usingFallback = !canonicalLive && (pt1Live || pt2Live);
  const combinedPtValue = canonicalLive
    ? (canonicalTag?.value ?? 0)
    : usingFallback
      ? fallbackPtValue
      : (canonicalTag?.value ?? 0);

  let connection: ConnectionState = canonicalConn;
  if (usingFallback) {
    const livePtConns = [pt1Live ? pt1Conn : null, pt2Live ? pt2Conn : null].filter(Boolean) as ConnectionState[];
    if (livePtConns.length > 0 && livePtConns.every(c => c === 'stale')) {
      connection = 'stale';
    } else {
      connection = combinedPtValue === 0 ? 'inactive' : 'connected';
    }
  }

  const isOffline = connection === 'no-data';
  const isStale = connection === 'stale';
  const tag = canonicalTag || {
    id: combinedId, label, unit: 'Bar', value: combinedPtValue,
    min: 0, max: 10, timestamp: new Date(), status: 'unknown' as const,
    isActive: true,
  };

  const displayTime = canonicalLive
    ? (canonicalTag?.lastDataTime ?? canonicalTag?.timestamp)
    : usingFallback
      ? (pt1Tag?.lastDataTime ?? pt2Tag?.lastDataTime ?? canonicalTag?.lastDataTime ?? tag.timestamp)
      : canonicalTag?.lastDataTime;

  const hasAlarmConfig = tag?.alarmEnabled && (tag?.highSetpoint !== undefined || tag?.lowSetpoint !== undefined);

  const badge = (() => {
    if (connection === 'connected') return { label: 'ON', cls: 'bg-success/15 text-success border border-success/30' };
    if (connection === 'inactive') return { label: 'ZERO', cls: 'bg-sky-500/15 text-sky-500 border border-sky-500/30' };
    if (connection === 'stale') return { label: 'STALE', cls: 'bg-amber-500/15 text-amber-500 border border-amber-500/30' };
    return { label: 'OFF', cls: 'bg-destructive/15 text-destructive border border-destructive/30 animate-pulse' };
  })();

  const borderClass =
    connection === 'no-data'
      ? 'border-destructive/50'
      : connection === 'stale'
        ? 'border-amber-500/50'
        : connection === 'inactive'
          ? 'border-sky-500/30'
          : 'border-primary/30';

  const ConnIcon = () => {
    if (connection === 'connected') return <Wifi className="w-2.5 h-2.5 sm:w-3 sm:h-3 text-success shrink-0" />;
    if (connection === 'inactive') return <CircleSlash className="w-2.5 h-2.5 sm:w-3 sm:h-3 text-sky-500 shrink-0" />;
    if (connection === 'stale') return <AlertTriangle className="w-2.5 h-2.5 sm:w-3 sm:h-3 text-amber-500 shrink-0" />;
    return <WifiOff className="w-2.5 h-2.5 sm:w-3 sm:h-3 text-destructive animate-pulse shrink-0" />;
  };

  const age = isStale ? formatRelativeAge(displayTime) : '';
  const timeText = displayTime ? formatLastTimestamp(displayTime) : (tag.timestamp ? formatLastTimestamp(tag.timestamp) : '--:--:--');

  return (
    <>
      <div className="premium-card rounded-xl p-3 sm:p-4 flex flex-col h-full opacity-0 animate-fade-in relative overflow-visible cursor-pointer"
        onClick={() => setShowTrend(true)}>
        <div className="absolute top-0 left-0 right-0 h-[3px] bg-gradient-to-r from-transparent via-primary to-transparent rounded-t-xl z-10" />
        <div className={`absolute -inset-[1px] rounded-xl border pointer-events-none z-10 ${borderClass}`} />
        <div className="flex items-center justify-between mb-1.5 sm:mb-2 shrink-0">
          <div className="flex items-center gap-1 min-w-0">
            <ConnIcon />
            <span className="text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{label}</span>
            <span className={`text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider shrink-0 ${badge.cls}`}>
              {badge.label}
            </span>
          </div>
          <div className="flex gap-0 sm:gap-0.5 shrink-0">
            <Tooltip delayDuration={150}>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="h-5 w-5 sm:h-6 sm:w-6 hover:bg-primary/10"
                  onClick={(e) => { e.stopPropagation(); setShowTrend(true); }}>
                  <TrendingUp className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" className="z-[100]"><p>View Trends</p></TooltipContent>
            </Tooltip>
            <Tooltip delayDuration={150}>
              <TooltipTrigger asChild>
                <Button variant={hasAlarmConfig ? "default" : "ghost"} size="icon"
                  className={`h-5 w-5 sm:h-6 sm:w-6 ${hasAlarmConfig ? 'bg-primary text-primary-foreground' : 'hover:bg-primary/10'}`}
                  onClick={(e) => { e.stopPropagation(); setShowAlarm(true); }}>
                  <Bell className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" className="z-[100]"><p>Alarm Settings</p></TooltipContent>
            </Tooltip>
          </div>
        </div>
        <div className="flex-1 flex items-center justify-center py-0.5 sm:py-1 overflow-hidden">
          {isOffline ? (
            <div className="flex flex-col items-center justify-center text-center gap-1.5 py-6 px-3 w-full rounded-lg bg-destructive/5 border border-destructive/20">
              <div className="w-9 h-9 rounded-full bg-destructive/10 flex items-center justify-center">
                <WifiOff className="w-4 h-4 text-destructive" />
              </div>
              <span className="text-xs font-semibold text-destructive">Offline / No Signal</span>
              <span className="text-[10px] text-muted-foreground font-mono">
                {canonicalTag?.lastDataTime
                  ? `Last: ${combinedPtValue.toFixed(2)} Bar at ${formatLastTimestamp(canonicalTag.lastDataTime)}`
                  : 'Awaiting telemetry'}
              </span>
            </div>
          ) : (
            <CombinedPtGauge value={combinedPtValue} pt1Value={pt1Val} pt2Value={pt2Val}
              pump1Running={pump1Running} pump2Running={pump2Running} min={0} max={10} unit="Bar" size={160} />
          )}
        </div>
        <div className="shrink-0 mt-auto">
          {(tag?.highSetpoint !== undefined || tag?.lowSetpoint !== undefined) && (
            <div className="flex gap-0.5 sm:gap-1 text-xs mt-1">
              {tag?.highSetpoint !== undefined && (
                <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${!isOffline && combinedPtValue > tag.highSetpoint ? 'bg-destructive/20 text-destructive' : 'bg-secondary text-muted-foreground'}`}>
                  H:{tag.highSetpoint}
                </span>
              )}
              {tag?.lowSetpoint !== undefined && (
                <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${!isOffline && combinedPtValue < tag.lowSetpoint ? 'bg-warning/20 text-warning' : 'bg-secondary text-muted-foreground'}`}>
                  L:{tag.lowSetpoint}
                </span>
              )}
            </div>
          )}
          <div className="flex items-center gap-1 mt-1">
            {connection === 'connected' && <div className="w-1.5 h-1.5 rounded-full bg-success pulse-live shrink-0" />}
            {connection === 'stale' && <div className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />}
            <span className={`text-[9px] sm:text-[10px] font-mono truncate ${isStale ? 'text-amber-500' : 'text-muted-foreground'}`}>
              {isStale && age ? `${age} · ${timeText}` : isOffline && !canonicalTag?.lastDataTime ? 'No signal' : timeText}
            </span>
          </div>
        </div>
      </div>
      {showTrend && (
        <SensorTrendModal open={showTrend} onOpenChange={setShowTrend}
          tagId={combinedId} label={label} unit="Bar" section="wtp"
          highSetpoint={tag?.highSetpoint} lowSetpoint={tag?.lowSetpoint}
          currentValue={isOffline ? undefined : combinedPtValue} />
      )}
      {showAlarm && (
        <AlarmSettingsModal open={showAlarm} onOpenChange={setShowAlarm}
          tag={tag} section="wtp" onSave={(settings: AlarmSettings) => updateTagAlarmSettings('wtp', tag.id, settings)} />
      )}
    </>
  );
};

const WtpPage: React.FC = () => {
  const { wtpTags } = useScada();
  const navigate = useNavigate();
  const [viewMode, setViewMode] = useState<'cards' | 'process'>('cards');

  const sensorMap = useMemo(() => {
    const map: Record<string, typeof WTP_SENSORS[0]> = {};
    WTP_SENSORS.forEach(s => { map[s.id] = s; });
    return map;
  }, []);

  const ltIds = useMemo(() => WTP_SENSORS.filter(s => s.instrumentType === 'lt' && !s.notInstalled).map(s => s.id), []);
  const flowIds = useMemo(() => WTP_SENSORS.filter(s => s.instrumentType === 'flow' && !s.notInstalled).map(s => s.id), []);
  const inletAnalyzerIds = useMemo(() => WTP_SENSORS.filter(s => s.subsection === 'inlet' && !s.notInstalled).map(s => s.id), []);
  const outletAnalyzerIds = useMemo(() => WTP_SENSORS.filter(s => s.subsection === 'outlet' && !s.notInstalled).map(s => s.id), []);
  const kwSensor = WTP_SENSORS.find(s => s.instrumentType === 'kw' && !s.notInstalled);
  const totalizerSensor = WTP_SENSORS.find(s => s.instrumentType === 'totalizer' && !s.notInstalled);
  const installedCount = useMemo(
    () => wtpTags.length > 0 ? wtpTags.filter(t => !t.notInstalled).length : WTP_SENSORS.filter(s => !s.notInstalled).length,
    [wtpTags]
  );

  const pumpPtPairs = useMemo(() => {
    const pairs = [
      { pumpId: 'WTP-Pump1', ptId: 'WTP-PT1' },
      { pumpId: 'WTP-Pump2', ptId: 'WTP-PT2' },
      { pumpId: 'WTP-Pump3', ptId: 'WTP-PT3' },
      { pumpId: 'WTP-Pump4', ptId: 'WTP-PT4' },
    ];
    return pairs.filter(p => !sensorMap[p.pumpId]?.notInstalled);
  }, [sensorMap]);

  const primaryIds = useMemo(
    () => [...ltIds, ...flowIds, totalizerSensor?.id, kwSensor?.id].filter(Boolean) as string[],
    [ltIds, flowIds, totalizerSensor?.id, kwSensor?.id]
  );

  const sections = useMemo(() => {
    const getTag = (sensorId: string) => wtpTags.find(t => t.id === sensorId);
    const list = [];

    list.push({
      id: 'wtp-sec-primary',
      content: (
        <div className="mb-8">
          <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2">
            <div className="w-2 h-2 rounded-full bg-primary pulse-live" />
            Levels, Flow & Metering
          </h3>
          <SortableCardGrid groupKey="wtp-primary" sensorIds={primaryIds} className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 sm:gap-6 w-full">
            {(orderedIds) => orderedIds.map((id, itemIdx) => {
              const sensor = sensorMap[id];
              const tag = getTag(id);
              if (!sensor || !tag || sensor.notInstalled || tag.notInstalled) return null;
              return (
                <SortableItem key={id} id={id}>
                  <InstrumentCard tag={tag} sensor={sensor} section="wtp" index={itemIdx} />
                </SortableItem>
              );
            })}
          </SortableCardGrid>
        </div>
      ),
    });

    if (inletAnalyzerIds.length > 0) {
      list.push({
        id: 'wtp-sec-inlet',
        content: (
          <div className="mb-8">
            <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2" style={{ animationDelay: '100ms' }}>
              <div className="w-2 h-2 rounded-full bg-accent pulse-live" />
              Water Quality — Inlet
            </h3>
            <SortableCardGrid groupKey="wtp-inlet" sensorIds={inletAnalyzerIds} className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 max-w-4xl">
              {(orderedIds) => orderedIds.map((id, itemIdx) => {
                const sensor = sensorMap[id];
                const tag = getTag(id);
                if (!sensor || !tag || sensor.notInstalled || tag.notInstalled) return null;
                return (
                  <SortableItem key={id} id={id}>
                    <InstrumentCard tag={tag} sensor={sensor} section="wtp" index={primaryIds.length + itemIdx} />
                  </SortableItem>
                );
              })}
            </SortableCardGrid>
          </div>
        ),
      });
    }

    if (outletAnalyzerIds.length > 0) {
      list.push({
        id: 'wtp-sec-outlet',
        content: (
          <div className="mb-8">
            <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2" style={{ animationDelay: '150ms' }}>
              <div className="w-2 h-2 rounded-full bg-accent pulse-live" />
              Water Quality — Outlet
            </h3>
            <SortableCardGrid groupKey="wtp-outlet" sensorIds={outletAnalyzerIds} className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 sm:gap-6 max-w-6xl">
              {(orderedIds) => orderedIds.map((id, itemIdx) => {
                const sensor = sensorMap[id];
                const tag = getTag(id);
                if (!sensor || !tag || sensor.notInstalled || tag.notInstalled) return null;
                return (
                  <SortableItem key={id} id={id}>
                    <InstrumentCard tag={tag} sensor={sensor} section="wtp" index={primaryIds.length + inletAnalyzerIds.length + itemIdx} />
                  </SortableItem>
                );
              })}
            </SortableCardGrid>
          </div>
        ),
      });
    }

    const pumpBaseIndex = primaryIds.length + inletAnalyzerIds.length + outletAnalyzerIds.length;

    list.push({
      id: 'wtp-sec-pumps',
      content: (
        <div className="mb-8">
          <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2" style={{ animationDelay: '150ms' }}>
            <div className="w-2 h-2 rounded-full bg-warning pulse-live" />
            HT Pumps, Pressure & Combined PT
          </h3>
          {/* Row 1: Active Pumps with their individual PTs */}
          <div className={`grid gap-4 sm:gap-6 w-full ${pumpPtPairs.length <= 2 ? 'grid-cols-1 sm:grid-cols-2 max-w-4xl' : 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4'}`}>
            {pumpPtPairs.map(({ pumpId, ptId }, pairIdx) => {
              const pumpSensor = sensorMap[pumpId];
              const pumpTag = getTag(pumpId);
              const ptSensor = sensorMap[ptId];
              const ptTag = getTag(ptId);
              return (
                <div key={pumpId} className="flex flex-col gap-3">
                  {pumpSensor && pumpTag && (
                    <InstrumentCard tag={pumpTag} sensor={pumpSensor} section="wtp" index={pumpBaseIndex + pairIdx * 2} pumpComponent="wtp" />
                  )}
                  {ptSensor && ptTag && (
                    <InstrumentCard tag={ptTag} sensor={ptSensor} section="wtp" index={pumpBaseIndex + pairIdx * 2 + 1} />
                  )}
                </div>
              );
            })}
          </div>
          {/* Row 2: Combined Pressure Gauges */}
          <div className={`grid gap-4 sm:gap-6 mt-6 mx-auto ${!sensorMap['WTP-CombinedPT2']?.notInstalled ? 'grid-cols-1 sm:grid-cols-2 max-w-4xl' : 'grid-cols-1 max-w-md'}`}>
            {!sensorMap['WTP-CombinedPT1']?.notInstalled && (
              <WtpCombinedPtCard
                combinedId="WTP-CombinedPT1" label="Combined Pressure (P1+P2)"
                pt1Id="WTP-PT1" pt2Id="WTP-PT2" pump1Id="WTP-Pump1" pump2Id="WTP-Pump2"
                tags={wtpTags}
              />
            )}
            {!sensorMap['WTP-CombinedPT2']?.notInstalled && (
              <WtpCombinedPtCard
                combinedId="WTP-CombinedPT2" label="Combined Pressure (P3+P4)"
                pt1Id="WTP-PT3" pt2Id="WTP-PT4" pump1Id="WTP-Pump3" pump2Id="WTP-Pump4"
                tags={wtpTags}
              />
            )}
          </div>
        </div>
      ),
    });

    return list;
  }, [primaryIds, inletAnalyzerIds, outletAnalyzerIds, wtpTags, sensorMap, pumpPtPairs]);

  return (
    <div className="min-h-screen flex flex-col bg-background grid-pattern">
      <main className="flex-1 container mx-auto px-4 py-6 md:py-8">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6 opacity-0 animate-fade-in">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-xl bg-accent/10 shrink-0">
              <WtpIcon size={36} />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg sm:text-xl md:text-2xl font-bold text-foreground truncate">Water Treatment Plant (WTP)</h2>
              <p className="text-xs sm:text-sm text-muted-foreground">{installedCount} instruments monitoring</p>
            </div>
          </div>
          <div className="flex items-center gap-2 sm:gap-3 flex-wrap sm:shrink-0">
            {/* Cards / Process View Toggle */}
            <div className="flex items-center gap-1 p-1 rounded-lg bg-secondary border border-border">
              <Button
                variant={viewMode === 'cards' ? 'default' : 'ghost'}
                size="sm"
                className="gap-1.5 h-8 text-xs"
                onClick={() => setViewMode('cards')}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant={viewMode === 'process' ? 'default' : 'ghost'}
                size="sm"
                className="gap-1.5 h-8 text-xs"
                onClick={() => setViewMode('process')}
              >
                <Activity className="h-3.5 w-3.5" />
              </Button>
            </div>
            <button
              onClick={() => navigate('/analytics/wtp')}
              className="flex items-center gap-1.5 sm:gap-2 px-3 py-2 sm:px-4 sm:py-2.5 rounded-xl bg-accent/10 hover:bg-accent/20 text-accent border border-accent/20 hover:border-accent/40 transition-all duration-200 hover:scale-105 active:scale-95 shrink-0 group"
            >
              <BarChart2 className="h-4 w-4 sm:h-[18px] sm:w-[18px] group-hover:scale-110 transition-transform" />
              <span className="text-xs sm:text-sm font-semibold hidden sm:inline">View Analytics</span>
              <span className="text-xs font-semibold sm:hidden">Analytics</span>
            </button>
          </div>
        </div>

        {viewMode === 'cards' ? (
          <SortableSectionList groupKey="wtp-sections" sections={sections} />
        ) : (
          <WtpProcessSimulation />
        )}
      </main>
      <StatusBar />
    </div>
  );
};

export default WtpPage;
