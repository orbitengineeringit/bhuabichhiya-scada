import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useScada, TagData } from '@/contexts/ScadaContext';
import StatusBar from '@/components/StatusBar';
import InstrumentCard from '@/components/InstrumentCard';
import CombinedPtGauge from '@/components/instruments/CombinedPtGauge';
import SortableCardGrid, { SortableItem } from '@/components/SortableCardGrid';
import SortableSectionList from '@/components/SortableSectionList';
import IntakeProcessSimulation from '@/components/IntakeProcessSimulation';
import { INTAKE_SENSORS } from '@/config/buaBicchiyaSensors';
import { TrendingUp, Bell, Wifi, WifiOff, CircleSlash, AlertTriangle, BarChart2, LayoutGrid, Activity } from 'lucide-react';
import IntakeIcon from '@/components/icons/IntakeIcon';
import SensorTrendModal from '@/components/SensorTrendModal';
import AlarmSettingsModal, { AlarmSettings } from '@/components/AlarmSettingsModal';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTagConnection, formatLastSeen } from '@/hooks/useTagConnection';
import {
  formatLastTimestamp,
  formatRelativeAge,
  resolveCombinedPtState,
  summarizeTagGroup,
} from '@/components/tagFreshness';

const useSectionFreshness = (tags: TagData[], ids?: string[]) => {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => (t + 1) % 1_000_000), 1000);
    return () => clearInterval(id);
  }, []);

  return summarizeTagGroup(tags, ids);
};

const SectionStatusDot: React.FC<{ tags: TagData[]; ids: string[]; activeClass: string }> = ({ tags, ids, activeClass }) => {
  const { state } = useSectionFreshness(tags, ids);
  if (state === 'live') return <div className={`w-2 h-2 rounded-full ${activeClass} pulse-live`} />;
  if (state === 'zero') return <div className="w-2 h-2 rounded-full bg-sky-500" />;
  if (state === 'stale') return <div className="w-2 h-2 rounded-full bg-amber-500" />;
  return <div className="w-2 h-2 rounded-full bg-destructive/60" />;
};

const HEADER_BADGE_MAP = {
  live: { label: 'LIVE', dot: 'bg-success pulse-live', cls: 'bg-success/15 text-success border border-success/30' },
  zero: { label: 'ZERO', dot: 'bg-sky-500', cls: 'bg-sky-500/15 text-sky-500 border border-sky-500/30' },
  stale: { label: 'STALE', dot: 'bg-amber-500', cls: 'bg-amber-500/15 text-amber-500 border border-amber-500/30' },
  offline: { label: 'OFF', dot: 'bg-destructive/60', cls: 'bg-destructive/15 text-destructive border border-destructive/30' },
} as const;

const IntakeHeaderStatus: React.FC<{ tags: TagData[]; installedCount: number }> = ({ tags, installedCount }) => {
  const { state, latestTag } = useSectionFreshness(tags);
  const meta = HEADER_BADGE_MAP[state];
  return (
    <div className="min-w-0">
      <h2 className="text-xl md:text-2xl font-bold text-foreground flex items-center gap-2 flex-wrap">
        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${meta.dot}`} />
        <span className="truncate">Intake Well</span>
        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md tracking-wider shrink-0 ${meta.cls}`}>
          {meta.label}
        </span>
      </h2>
      <p className="text-sm text-muted-foreground">
        {installedCount} instruments monitoring{latestTag?.lastDataTime ? ` · ${formatLastSeen(latestTag)}` : ''}
      </p>
    </div>
  );
};

/** Sub-component so Combined PT card can have its own state for Trend & Alarm Modals */
const CombinedPtCard: React.FC<{
  combinedId?: string; pt1Id?: string; pt2Id?: string;
  tags: TagData[]; section: 'intake' | 'wtp';
}> = ({ combinedId = 'INT-CombinedPT', pt1Id = 'INT-PT1', pt2Id = 'INT-PT2', tags, section }) => {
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

  const {
    combinedPtValue,
    pt1Val,
    pt2Val,
    pump1Running,
    pump2Running,
    connection,
    isStale,
    isOffline,
    displayTime,
  } = resolveCombinedPtState(canonicalTag, pt1Tag, pt2Tag, canonicalConn, pt1Conn, pt2Conn);

  const tag = canonicalTag || {
    id: combinedId, label: 'Combined Pressure (P1+P2)', unit: 'Bar', value: combinedPtValue,
    min: 0, max: 10, timestamp: new Date(), status: 'unknown' as const, isActive: true,
  };

  const handleAlarmSave = (settings: AlarmSettings) => {
    updateTagAlarmSettings(section, tag.id, settings);
  };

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

  const age = displayTime ? formatRelativeAge(displayTime) : '';
  const timeText = displayTime ? formatLastTimestamp(displayTime) : (tag.timestamp ? formatLastTimestamp(tag.timestamp) : '--:--:--');

  return (
    <>
      <div
        className="premium-card rounded-xl p-3 sm:p-4 flex flex-col h-full opacity-0 animate-fade-in relative overflow-visible cursor-pointer"
        onClick={() => setShowTrend(true)}
      >
        <div className="absolute top-0 left-0 right-0 h-[3px] bg-gradient-to-r from-transparent via-primary to-transparent rounded-t-xl z-10" />
        <div className={`absolute -inset-[1px] rounded-xl border pointer-events-none z-10 ${borderClass}`} />
        <div className="flex items-center justify-between mb-1.5 sm:mb-2 shrink-0">
          <div className="flex items-center gap-1 min-w-0">
            <ConnIcon />
            <span className="text-[10px] sm:text-xs text-muted-foreground font-medium truncate">Combined Pressure (P1+P2)</span>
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
            <CombinedPtGauge value={combinedPtValue} pt1Value={pt1Val} pt2Value={pt2Val} pump1Running={pump1Running} pump2Running={pump2Running} min={0} max={10} unit="Bar" size={160} />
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
            {connection === 'inactive' && <div className="w-1.5 h-1.5 rounded-full bg-sky-500 shrink-0" />}
            {connection === 'stale' && <div className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />}
            {connection === 'no-data' && <div className="w-1.5 h-1.5 rounded-full bg-destructive shrink-0" />}
            <span className={`text-[9px] sm:text-[10px] font-mono truncate ${isStale ? 'text-amber-500' : 'text-muted-foreground'}`}>
              {isOffline && !canonicalTag?.lastDataTime ? 'No signal' : age ? `${age} · ${timeText}` : timeText}
            </span>
          </div>
        </div>
      </div>
      {showTrend && (
        <SensorTrendModal
          open={showTrend} onOpenChange={setShowTrend}
          tagId={combinedId} label="Combined Pressure (P1+P2)" unit="Bar" section={section}
          highSetpoint={tag?.highSetpoint} lowSetpoint={tag?.lowSetpoint}
          currentValue={isOffline ? undefined : combinedPtValue}
        />
      )}
      {showAlarm && (
        <AlarmSettingsModal
          open={showAlarm} onOpenChange={setShowAlarm}
          tag={tag} section={section} onSave={handleAlarmSave}
        />
      )}
    </>
  );
};

const IntakePage: React.FC = () => {
  const { intakeTags } = useScada();
  const navigate = useNavigate();
  const [viewMode, setViewMode] = useState<'cards' | 'process'>('cards');

  const ptSensors = useMemo(() => INTAKE_SENSORS.filter(s => s.instrumentType === 'pt' && !s.notInstalled), []);
  const ltSensor = useMemo(() => INTAKE_SENSORS.find(s => s.instrumentType === 'lt' && !s.notInstalled), []);
  const flowSensor = useMemo(() => INTAKE_SENSORS.find(s => s.instrumentType === 'flow' && !s.notInstalled), []);
  const kwSensor = useMemo(() => INTAKE_SENSORS.find(s => s.instrumentType === 'kw' && !s.notInstalled), []);
  const totalizerSensor = useMemo(() => INTAKE_SENSORS.find(s => s.instrumentType === 'totalizer' && !s.notInstalled), []);
  const pumpSensors = useMemo(() => INTAKE_SENSORS.filter(s => s.instrumentType === 'pump' && !s.notInstalled), []);
  const installedCount = useMemo(
    () => intakeTags.length > 0 ? intakeTags.filter(t => !t.notInstalled).length : INTAKE_SENSORS.filter(s => !s.notInstalled).length,
    [intakeTags]
  );

  const sensorMap = useMemo(() => {
    const map: Record<string, typeof INTAKE_SENSORS[0]> = {};
    INTAKE_SENSORS.forEach(s => { map[s.id] = s; });
    return map;
  }, []);

  const ptIds = useMemo(() => [...ptSensors.map(s => s.id), 'INT-CombinedPT'], [ptSensors]);
  const midIds = useMemo(() => [ltSensor?.id, flowSensor?.id, kwSensor?.id].filter(Boolean) as string[], [ltSensor?.id, flowSensor?.id, kwSensor?.id]);
  const mainIds = useMemo(() => [...midIds, totalizerSensor?.id].filter(Boolean) as string[], [midIds, totalizerSensor?.id]);
  const pumpIds = useMemo(() => pumpSensors.map(s => s.id), [pumpSensors]);

  const sections = useMemo(() => {
    const getTag = (sensorId: string) => intakeTags.find(t => t.id === sensorId);
    return [
      {
        id: 'intake-sec-main',
        content: (
          <div className="mb-8">
            <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2">
              <SectionStatusDot tags={intakeTags} ids={mainIds} activeClass="bg-primary" />
              Main Process (Level, Flow & Energy)
            </h3>
            <SortableCardGrid groupKey="intake-main" sensorIds={mainIds} className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 sm:gap-6 w-full">
              {(orderedIds) => orderedIds.map((id, itemIdx) => {
                const sensor = id === totalizerSensor?.id ? totalizerSensor : sensorMap[id];
                const tag = getTag(id);

                if (!sensor || !tag || sensor.notInstalled || tag.notInstalled) return null;
                return (
                  <SortableItem key={id} id={id}>
                    <InstrumentCard tag={tag} sensor={sensor} section="intake" index={itemIdx} />
                  </SortableItem>
                );
              })}
            </SortableCardGrid>
          </div>
        ),
      },
      {
        id: 'intake-sec-pumps',
        content: (
          <div className="mb-8">
            <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2" style={{ animationDelay: '100ms' }}>
              <SectionStatusDot tags={intakeTags} ids={pumpIds} activeClass="bg-warning" />
              VT Pumps
            </h3>
            <SortableCardGrid groupKey="intake-pumps" sensorIds={pumpIds} className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 max-w-4xl mx-auto">
              {(orderedIds) => orderedIds.map((id, itemIdx) => {
                const sensor = sensorMap[id];
                const tag = getTag(id);
                if (!sensor || !tag || sensor.notInstalled || tag.notInstalled) return null;
                return (
                  <SortableItem key={id} id={id}>
                    <InstrumentCard tag={tag} sensor={sensor} section="intake" index={mainIds.length + itemIdx} pumpComponent="intake" />
                  </SortableItem>
                );
              })}
            </SortableCardGrid>
          </div>
        ),
      },
      {
        id: 'intake-sec-pt',
        content: (
          <div className="mb-8">
            <h3 className="text-lg font-semibold text-foreground mb-4 opacity-0 animate-fade-in flex items-center gap-2" style={{ animationDelay: '150ms' }}>
              <SectionStatusDot tags={intakeTags} ids={ptIds} activeClass="bg-destructive" />
              Pump Pressures
            </h3>
            <SortableCardGrid groupKey="intake-pt" sensorIds={ptIds} className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-6 max-w-6xl mx-auto">
              {(orderedIds) => orderedIds.map((id, itemIdx) => {
                if (id === 'INT-CombinedPT') {
                  return (
                    <SortableItem key={id} id={id}>
                      <CombinedPtCard
                        combinedId="INT-CombinedPT"
                        pt1Id="INT-PT1"
                        pt2Id="INT-PT2"
                        tags={intakeTags}
                        section="intake"
                      />
                    </SortableItem>
                  );
                }
                const sensor = sensorMap[id];
                const tag = getTag(id);
                if (!sensor || !tag || sensor.notInstalled || tag.notInstalled) return null;
                return (
                  <SortableItem key={id} id={id}>
                    <InstrumentCard tag={tag} sensor={sensor} section="intake" index={mainIds.length + pumpIds.length + itemIdx} />
                  </SortableItem>
                );
              })}
            </SortableCardGrid>
          </div>
        ),
      },
    ];
  }, [ptIds, mainIds, pumpIds, intakeTags, totalizerSensor, sensorMap]);

  return (
    <div className="min-h-screen flex flex-col bg-background grid-pattern">
      <main className="flex-1 container mx-auto px-4 py-6 md:py-8">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 mb-6 opacity-0 animate-fade-in">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-xl bg-primary/10 shrink-0">
              <IntakeIcon size={36} />
            </div>
            <IntakeHeaderStatus tags={intakeTags} installedCount={installedCount} />
          </div>
          <div className="flex items-center gap-2 sm:gap-3 flex-wrap shrink-0">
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
              onClick={() => navigate('/analytics/intake')}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-primary/10 hover:bg-primary/20 text-primary border border-primary/20 hover:border-primary/40 transition-all duration-200 hover:scale-105 active:scale-95 shrink-0 group"
            >
              <BarChart2 className="h-4 w-4 group-hover:scale-110 transition-transform" />
              <span className="text-xs font-semibold">Analytics</span>
            </button>
          </div>
        </div>

        {viewMode === 'cards' ? (
          <SortableSectionList groupKey="intake-sections" sections={sections} />
        ) : (
          <IntakeProcessSimulation />
        )}
      </main>
      <StatusBar />
    </div>
  );
};

export default IntakePage;
