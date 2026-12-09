import React, { useState, useEffect, useRef, memo, useCallback, useMemo } from 'react';
import { useScada, TagData } from '@/contexts/ScadaContext';
import { BuaBicchiyaSensor } from '@/config/buaBicchiyaSensors';
import PtGauge from './instruments/PtGauge';
import LevelBar from './instruments/LevelBar';
import FlowIndicator from './instruments/FlowIndicator';
import ValveIcon from './instruments/ValveIcon';
import KwBar from './instruments/KwBar';
import ChlorineAnalyzer from './instruments/ChlorineAnalyzer';
import PhAnalyzer from './instruments/PhAnalyzer';
import TurbidityAnalyzer from './instruments/TurbidityAnalyzer';
import OhtLevelTank from './instruments/OhtLevelTank';
import WtpLevelTank from './instruments/WtpLevelTank';
import TotalizerDisplay from './instruments/TotalizerDisplay';
import IntakePump from './instruments/IntakePump';
import WtpPump from './instruments/WtpPump';
import AlarmSettingsModal, { AlarmSettings } from './AlarmSettingsModal';
import SensorTrendModal from './SensorTrendModal';
import { Button } from '@/components/ui/button';
import { Bell, TrendingUp, Wifi, WifiOff, CircleSlash, AlertTriangle } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useTagConnection } from '@/hooks/useTagConnection';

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

const formatTagLastValue = (tag: TagData, sensor: BuaBicchiyaSensor): string => {
  if (sensor.type === 'digital') return tag.value > 0.5 ? 'ON' : 'OFF';
  const valStr = sensor.type === 'totalizer' ? tag.value.toLocaleString() : tag.value.toFixed(2);
  return tag.unit ? `${valStr} ${tag.unit}` : valStr;
};

interface InstrumentCardProps {
  tag: TagData;
  sensor: BuaBicchiyaSensor;
  section: 'intake' | 'oht' | 'wtp';
  index: number;
  pumpComponent?: 'intake' | 'wtp';
}

const InstrumentCard: React.FC<InstrumentCardProps> = memo(({ tag, sensor, section, index, pumpComponent }) => {
  const { updateTagAlarmSettings } = useScada();
  const [isFlickering, setIsFlickering] = useState(false);
  const [showAlarmSettings, setShowAlarmSettings] = useState(false);
  const [showTrends, setShowTrends] = useState(false);
  const prevValue = useRef(tag.value);
  useEffect(() => {
    if (prevValue.current !== tag.value) {
      setIsFlickering(true);
      const timer = setTimeout(() => setIsFlickering(false), 100);
      prevValue.current = tag.value;
      return () => clearTimeout(timer);
    }
  }, [tag.value]);

  // Single shared connection rule (see useTagConnection).
  // 'connected' | 'inactive' | 'stale' | 'no-data'
  const connection = useTagConnection(tag);
  const showNotInstalled = Boolean(sensor.notInstalled || tag.notInstalled);
  const isOffline = connection === 'no-data';
  const isStale = connection === 'stale';

  const handleAlarmSave = useCallback((settings: AlarmSettings) => {
    updateTagAlarmSettings(section, tag.id, settings);
  }, [updateTagAlarmSettings, section, tag.id]);

  const hasAlarmConfig = tag.alarmEnabled && (tag.highSetpoint !== undefined || tag.lowSetpoint !== undefined);
  const isDigital = sensor.type === 'digital';
  const isTotalizer = sensor.type === 'totalizer';

  const renderInstrument = () => {
    if (showNotInstalled && sensor.instrumentType !== 'kw') {
      return (
        <div className="flex flex-col items-center justify-center text-center gap-2 py-4">
          <div className="w-10 h-10 rounded-full bg-muted/50 flex items-center justify-center">
            <span className="text-lg">🚫</span>
          </div>
          <span className="text-xs font-semibold text-muted-foreground">Device Not Installed</span>
        </div>
      );
    }

    if (isOffline) {
      if (showNotInstalled) {
        return (
          <div className="flex flex-col items-center justify-center text-center gap-2 py-4">
            <div className="w-10 h-10 rounded-full bg-muted/50 flex items-center justify-center">
              <span className="text-lg">🚫</span>
            </div>
            <span className="text-xs font-semibold text-muted-foreground">Device Not Installed</span>
          </div>
        );
      }

      return (
        <div className="flex flex-col items-center justify-center text-center gap-1.5 py-4 px-2 w-full rounded-lg bg-destructive/5 border border-destructive/20">
          <div className="w-9 h-9 rounded-full bg-destructive/10 flex items-center justify-center">
            <WifiOff className="w-4 h-4 text-destructive" />
          </div>
          <span className="text-xs font-semibold text-destructive">Offline / No Signal</span>
          <span className="text-[10px] text-muted-foreground font-mono">
            {tag.lastDataTime
              ? `Last: ${formatTagLastValue(tag, sensor)} at ${formatLastTimestamp(tag.lastDataTime)}`
              : 'Awaiting telemetry'}
          </span>
        </div>
      );
    }
    
    switch (sensor.instrumentType) {
      case 'pt':
        return <PtGauge value={tag.value} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} size={130} />;
      case 'lt':
        if (section === 'oht') {
          return <OhtLevelTank value={tag.value} min={tag.min} max={tag.max} unit={tag.unit} />;
        }
        if (section === 'wtp') {
          const wtpVariant = sensor.id.includes('CW') ? 'clearwater' : 'backwash';
          return <WtpLevelTank value={tag.value} min={tag.min} max={tag.max} unit={tag.unit} variant={wtpVariant} />;
        }
        return <LevelBar value={tag.value} min={tag.min} max={tag.max} unit={tag.unit} label={tag.label} />;
      case 'flow': {
        const flowDir = sensor.id?.toLowerCase().includes('in') ? 'inlet' as const
          : sensor.id?.toLowerCase().includes('out') ? 'outlet' as const
          : undefined;
        return <FlowIndicator value={tag.value} unit={tag.unit} max={tag.max} direction={flowDir} />;
      }
      case 'totalizer':
        return <TotalizerDisplay value={tag.value} unit={tag.unit} />;
      case 'valve':
        return <ValveIcon isOpen={tag.value > 0.5} />;
      case 'kw':
        return (
          <div className="flex flex-col items-center w-full">
            <KwBar value={tag.value} max={tag.max} unit={tag.unit} />
            {showNotInstalled && (
              <span className="text-[10px] font-semibold text-destructive/70 mt-1">Device Not Installed</span>
            )}
          </div>
        );
      case 'pump':
        if (pumpComponent === 'wtp') {
          return <WtpPump isOn={tag.value > 0.5} label={sensor.label} size={100} />;
        }
        return <IntakePump isOn={tag.value > 0.5} label={sensor.label} size={100} />;
      case 'ph':
        return <PhAnalyzer value={tag.value} unit={tag.unit} />;
      case 'turbidity':
        return <TurbidityAnalyzer value={tag.value} max={tag.max} unit={tag.unit} />;
      case 'chlorine':
        return <ChlorineAnalyzer value={tag.value} max={tag.max} unit={tag.unit} />;
      case 'fcv': {
        const fcvOpen = tag.value > 1;
        return (
          <div className="text-center w-full flex flex-col items-center">
            <div className="relative w-full max-w-[120px] aspect-square mx-auto mb-2">
              <svg viewBox="0 0 64 64" className="w-full h-full drop-shadow-sm">
                {/* Background track */}
                <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--muted))" strokeWidth="5" />
                {/* Active arc */}
                <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--primary))" strokeWidth="5"
                  strokeDasharray={`${(tag.value / 100) * 175.93} 175.93`}
                  strokeLinecap="round" transform="rotate(-90 32 32)" className="transition-all duration-500" />
                {/* Pulsing glow ring when valve is open */}
                {fcvOpen && (
                  <circle cx="32" cy="32" r="28" fill="none" stroke="hsl(var(--primary))" strokeWidth="1.5" opacity="0.3">
                    <animate attributeName="r" values="28;31;28" dur="2s" repeatCount="indefinite" />
                    <animate attributeName="opacity" values="0.3;0.05;0.3" dur="2s" repeatCount="indefinite" />
                  </circle>
                )}
                {/* Flow indicator dots moving along the arc when open */}
                {fcvOpen && (
                  <circle r="2" fill="hsl(var(--primary))" opacity="0.6">
                    <animateMotion dur="2.5s" repeatCount="indefinite"
                      path="M32,4 A28,28 0 0,1 60,32" />
                    <animate attributeName="opacity" values="0;0.7;0" dur="2.5s" repeatCount="indefinite" />
                  </circle>
                )}
                {/* Center value */}
                <text x="32" y="38" textAnchor="middle" className="fill-foreground text-xl font-mono font-bold">{tag.value.toFixed(0)}%</text>
              </svg>
            </div>
            <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">FCV Position</span>
          </div>
        );
      }
      default:
        return (
          <div className="flex items-baseline gap-2">
            <span className={`text-3xl font-mono font-bold scada-value ${isFlickering ? 'value-flicker' : ''}`}>
              {tag.value.toFixed(2)}
            </span>
            <span className="text-xs text-muted-foreground">{tag.unit}</span>
          </div>
        );
    }
  };

  const getHealthBadge = () => {
    // 4-state badge so operators can tell ON, ZERO, STALE, and OFF instantly.
    let label: string;
    let className: string;
    if (connection === 'connected') {
      label = 'ON';
      className = 'bg-success/15 text-success border border-success/30';
    } else if (connection === 'inactive') {
      label = 'ZERO';
      className = 'bg-sky-500/15 text-sky-500 border border-sky-500/30';
    } else if (connection === 'stale') {
      label = 'STALE';
      className = 'bg-amber-500/15 text-amber-500 border border-amber-500/30';
    } else {
      label = 'OFF';
      className = 'bg-destructive/15 text-destructive border border-destructive/30 animate-pulse';
    }
    return (
      <span className={`text-[8px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded-md tracking-wider ${className}`}>
        {label}
      </span>
    );
  };

  const ConnIcon: React.FC<{ className?: string }> = ({ className }) => {
    if (connection === 'connected') return <Wifi className={`${className} text-success`} />;
    if (connection === 'inactive') return <CircleSlash className={`${className} text-sky-500`} />;
    if (connection === 'stale') return <AlertTriangle className={`${className} text-amber-500`} />;
    return <WifiOff className={`${className} text-destructive animate-pulse`} />;
  };

  const cardBorderClass =
    connection === 'no-data'
      ? 'border-destructive/50'
      : connection === 'stale'
        ? 'border-amber-500/50'
        : connection === 'inactive'
          ? 'border-sky-500/30'
          : '';

  const renderFooterTimestamp = () => {
    const timeText = tag.lastDataTime ? formatLastTimestamp(tag.lastDataTime) : tag.timestamp.toLocaleTimeString();
    const age = isStale ? formatRelativeAge(tag.lastDataTime) : '';
    return (
      <div className="flex items-center gap-1 mt-1">
        {connection === 'connected' && <div className="w-1.5 h-1.5 rounded-full bg-success pulse-live shrink-0" />}
        {connection === 'stale' && <div className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />}
        <span className={`text-[9px] sm:text-[10px] font-mono truncate ${isStale ? 'text-amber-500' : 'text-muted-foreground'}`}>
          {isStale && age ? `${age} · ${timeText}` : isOffline && !tag.lastDataTime ? 'No signal' : timeText}
        </span>
      </div>
    );
  };

  if (isDigital) {
    return (
      <div
        className={`premium-card rounded-xl p-3 sm:p-4 relative overflow-visible opacity-0 animate-fade-in flex flex-col h-full ${cardBorderClass}`}
        style={{ animationDelay: `${index * 40}ms` }}
      >
        <div className="relative z-10 flex flex-col flex-1">
          <div className="flex items-center justify-between mb-1.5 sm:mb-2">
            <div className="flex items-center gap-1 min-w-0">
              <ConnIcon className="w-2.5 h-2.5 sm:w-3 sm:h-3 shrink-0" />
              <span className="text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{sensor.label}</span>
            </div>
            {getHealthBadge()}
          </div>
          <div className="flex-1 flex items-center justify-center">
            {renderInstrument()}
          </div>
          {renderFooterTimestamp()}
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className={`
          premium-card rounded-xl p-2 sm:p-3 relative overflow-visible cursor-pointer
          opacity-0 animate-fade-in
          flex flex-col h-full
          ${cardBorderClass}
        `}
        style={{ animationDelay: `${index * 40}ms` }}
        onClick={() => setShowTrends(true)}
      >
        <div className="relative z-10 flex flex-col flex-1">
          <div className="flex items-center justify-between mb-1.5 sm:mb-2 shrink-0">
            <div className="flex items-center gap-1 min-w-0">
              <ConnIcon className="w-2.5 h-2.5 sm:w-3 sm:h-3 shrink-0" />
              <span className="text-[10px] sm:text-xs text-muted-foreground font-medium truncate">{sensor.label}</span>
              {getHealthBadge()}
            </div>
            <div className="flex gap-0 sm:gap-0.5 shrink-0">
              <Tooltip delayDuration={150}>
                  <TooltipTrigger asChild>
                    <Button variant="ghost" size="icon" className="h-5 w-5 sm:h-6 sm:w-6 hover:bg-primary/10"
                      onClick={(e) => { e.stopPropagation(); setShowTrends(true); }}>
                      <TrendingUp className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="z-[100]"><p>View Trends</p></TooltipContent>
                </Tooltip>
              <Tooltip delayDuration={150}>
                <TooltipTrigger asChild>
                  <Button variant={hasAlarmConfig ? "default" : "ghost"} size="icon"
                    className={`h-5 w-5 sm:h-6 sm:w-6 ${hasAlarmConfig ? 'bg-primary text-primary-foreground' : 'hover:bg-primary/10'}`}
                    onClick={(e) => { e.stopPropagation(); setShowAlarmSettings(true); }}>
                    <Bell className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top" className="z-[100]"><p>Alarm Settings</p></TooltipContent>
              </Tooltip>
            </div>
          </div>

          <div className="flex-1 flex items-center justify-center py-0.5 sm:py-1 overflow-hidden">
            {renderInstrument()}
          </div>

          <div className="shrink-0 mt-auto">
            {(tag.highSetpoint !== undefined || tag.lowSetpoint !== undefined) && (
              <div className="flex gap-0.5 sm:gap-1 text-xs mt-1">
                {tag.highSetpoint !== undefined && (
                  <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${!isOffline && tag.value > tag.highSetpoint ? 'bg-destructive/20 text-destructive' : 'bg-secondary text-muted-foreground'}`}>
                    H:{tag.highSetpoint}
                  </span>
                )}
                {tag.lowSetpoint !== undefined && (
                  <span className={`px-1 sm:px-1.5 py-0.5 rounded-md text-[9px] sm:text-[10px] font-mono ${!isOffline && tag.value < tag.lowSetpoint ? 'bg-warning/20 text-warning' : 'bg-secondary text-muted-foreground'}`}>
                    L:{tag.lowSetpoint}
                  </span>
                )}
              </div>
            )}

            {renderFooterTimestamp()}
          </div>
        </div>
      </div>

      {showAlarmSettings && (
        <AlarmSettingsModal open={showAlarmSettings} onOpenChange={setShowAlarmSettings}
          tag={tag} section={section} onSave={handleAlarmSave} />
      )}
      {showTrends && (
        <SensorTrendModal open={showTrends} onOpenChange={setShowTrends}
          tagId={tag.id} label={tag.label} unit={tag.unit} section={section}
          highSetpoint={tag.highSetpoint} lowSetpoint={tag.lowSetpoint} currentValue={isOffline ? undefined : tag.value} />
      )}
    </>
  );
}, (prev, next) => {
  return (
    prev.tag.value === next.tag.value &&
    prev.tag.timestamp === next.tag.timestamp &&
    prev.tag.lastDataTime === next.tag.lastDataTime &&
    prev.tag.highSetpoint === next.tag.highSetpoint &&
    prev.tag.lowSetpoint === next.tag.lowSetpoint &&
    prev.tag.alarmEnabled === next.tag.alarmEnabled &&
    prev.tag.status === next.tag.status &&
    prev.tag.notInstalled === next.tag.notInstalled &&
    prev.sensor.id === next.sensor.id &&
    prev.sensor.notInstalled === next.sensor.notInstalled &&
    prev.section === next.section &&
    prev.index === next.index &&
    prev.pumpComponent === next.pumpComponent
  );
});

InstrumentCard.displayName = 'InstrumentCard';

export default InstrumentCard;