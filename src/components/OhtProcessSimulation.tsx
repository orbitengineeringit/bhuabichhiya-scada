import React from 'react';
import { TagData } from '@/contexts/ScadaContext';
import { BuaBicchiyaSensor } from '@/config/buaBicchiyaSensors';

interface CircularGaugeProps {
  cx: number;
  cy: number;
  r: number;
  value: number;
  min: number;
  max: number;
  label: string;
  unit: string;
}

const CircularGauge: React.FC<CircularGaugeProps> = ({ cx, cy, r, value, min, max, label, unit }) => {
  const val = value;

  const pNorm = Math.max(0, Math.min(1, (val - min) / (max - min)));
  const percentage = pNorm * 100;
  const nAngle = -120 + pNorm * 240;
  const nLen = r - 12;

  const getCol = () => {
    if (percentage > 85) return 'hsl(var(--destructive))';
    if (percentage > 65) return 'hsl(var(--warning))';
    return 'hsl(var(--success))';
  };

  const arc = (s: number, e: number, radius: number) => {
    const sr = (s - 90) * (Math.PI / 180), er = (e - 90) * (Math.PI / 180);
    const x1 = cx + radius * Math.cos(sr), y1 = cy + radius * Math.sin(sr);
    const x2 = cx + radius * Math.cos(er), y2 = cy + radius * Math.sin(er);
    return `M ${x1} ${y1} A ${radius} ${radius} 0 ${e - s > 180 ? 1 : 0} 1 ${x2} ${y2}`;
  };

  const arcR = r - 8;
  const arcStroke = 6;

  return (
    <g>
      {/* Outer Metallic Case */}
      <circle cx={cx} cy={cy} r={r + 8} fill="#475569" />
      <circle cx={cx} cy={cy} r={r + 6} fill="#64748b" />
      <circle cx={cx} cy={cy} r={r + 4} fill="#334155" />

      {/* Gauge Face */}
      <circle cx={cx} cy={cy} r={r} fill="hsl(var(--card))" stroke="hsl(var(--border))" strokeWidth="2" />

      {/* Zone Arcs */}
      <path d={arc(-120, 120, arcR)} fill="none" stroke="hsl(var(--border))" strokeWidth={arcStroke} strokeLinecap="round" />
      <path d={arc(-120, -120 + 240 * 0.65, arcR)} fill="none" stroke="hsl(var(--success) / 0.3)" strokeWidth={arcStroke} strokeLinecap="round" />
      <path d={arc(-120 + 240 * 0.65, -120 + 240 * 0.85, arcR)} fill="none" stroke="hsl(var(--warning) / 0.4)" strokeWidth={arcStroke} strokeLinecap="round" />
      <path d={arc(-120 + 240 * 0.85, 120, arcR)} fill="none" stroke="hsl(var(--destructive) / 0.4)" strokeWidth={arcStroke} strokeLinecap="round" />

      {/* Active Value Arc */}
      {percentage > 2 && (
        <path d={arc(-120, nAngle, arcR)} fill="none" stroke={getCol()} strokeWidth={arcStroke + 2} strokeLinecap="round" />
      )}

      {/* Ticks & Labels */}
      {Array.from({ length: 6 }).map((_, i) => {
        const tickVal = min + (i / 5) * (max - min);
        const tickAngle = -120 + (i / 5) * 240;
        const rad = (tickAngle - 90) * (Math.PI / 180);
        const x1 = cx + (r - 12) * Math.cos(rad);
        const y1 = cy + (r - 12) * Math.sin(rad);
        const x2 = cx + (r - 4) * Math.cos(rad);
        const y2 = cy + (r - 4) * Math.sin(rad);
        return (
          <g key={i}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="hsl(var(--muted-foreground))" strokeWidth={r > 45 ? "2" : "1.5"} />
            <text x={cx + (r - (r > 45 ? 25 : 20)) * Math.cos(rad)} y={cy + (r - (r > 45 ? 25 : 20)) * Math.sin(rad) + 5} fontSize={r > 45 ? "11" : "9"} textAnchor="middle" fill="hsl(var(--muted-foreground))" fontWeight="800">
              {tickVal.toFixed(0)}
            </text>
          </g>
        );
      })}

      {/* Needle */}
      <g transform={`rotate(${nAngle}, ${cx}, ${cy})`}>
        <line x1={cx} y1={cy} x2={cx} y2={cy - nLen} stroke={getCol()} strokeWidth="3" strokeLinecap="round" style={{ transition: 'all 1s ease-in-out' }} />
        <circle cx={cx} cy={cy} r="5" fill="#1e293b" />
        <circle cx={cx} cy={cy} r="2" fill={getCol()} />
      </g>

      {/* Label and Digital Display */}
      <rect x={cx - (r > 45 ? 40 : 30)} y={cy - r - (r > 45 ? 30 : 25)} width={r > 45 ? 80 : 60} height={r > 45 ? 22 : 18} rx="4" fill="hsl(var(--card))" stroke="hsl(var(--border))" strokeWidth="1" />
      <text x={cx} y={cy - r - (r > 45 ? 14 : 12)} textAnchor="middle" fontSize={r > 45 ? 12 : 10} fontWeight="900" fill="hsl(var(--foreground))" letterSpacing="0.5px text-transform uppercase">{label}</text>

      <rect x={cx - (r > 45 ? 36 : 28)} y={cy + r + 10} width={r > 45 ? 72 : 56} height={r > 45 ? 28 : 24} rx="5" fill="hsl(var(--secondary))" stroke="hsl(var(--border))" strokeWidth="1" />
      <text x={cx} y={cy + r + (r > 45 ? 30 : 27)} textAnchor="middle" fontSize={r > 45 ? 15 : 13} fontWeight="800" fill="hsl(var(--foreground))" fontFamily="ui-monospace, monospace">
        {val.toFixed(1)} <tspan fontSize={r > 45 ? 10 : 8} fill="hsl(var(--muted-foreground))">{unit}</tspan>
      </text>
    </g>
  );
};

export interface OhtProcessSimulationProps {
  sensors: BuaBicchiyaSensor[];
  tags: TagData[];
  config: { title: string };
}

const OhtProcessSimulation: React.FC<OhtProcessSimulationProps> = ({ sensors, tags, config }) => {
  const getTag = (mqttKey: string) => tags.find(t => t.id === sensors.find(s => s.mqttKey === mqttKey)?.id);

  const ltTag = getTag('LEVEL');
  const ltVal = ltTag?.value ?? 0;

  const ptTag = getTag('PT_01');
  const fInTag = getTag('FLOW');
  const fOutTag = getTag('FLOW_OUT');
  const fOutInstalled = !fOutTag?.notInstalled;

  const totalizerSensor = sensors.find(s => s.instrumentType === 'totalizer');
  const totTag = totalizerSensor ? tags.find(t => t.id === totalizerSensor.id) : null;

  // FCV is ON (open/direct) whenever this OHT has received any SCADA data; OFF only when zero data exists for this OHT.
  const hasOhtData = sensors
    .filter(s => !s.notInstalled)
    .some(s => {
      const tag = tags.find(t => t.id === s.id);
      if (!tag) return false;
      if (tag.lastDataTime) {
        const ms = new Date(tag.lastDataTime).getTime();
        if (Number.isFinite(ms)) return true;
      }
      return tag.source === 'mqtt' || tag.source === 'historian' || tag.status === 'connected';
    });

  const ptVal = ptTag?.value ?? 0;
  const fInVal = fInTag?.value ?? 0;
  const fOutVal = fOutInstalled ? (fOutTag?.value ?? 0) : 0;
  const totVal = totTag?.value ?? 0;

  // Visual constants matching IntakeProcessSimulation
  const pBody = "hsl(220 60% 42%)";
  const pLight = "hsl(220 55% 52%)";
  const pDark = "hsl(220 65% 32%)";
  const pVDark = "hsl(220 70% 22%)";
  const pipeW = 18;

  const drawWaterFlow = (d: string, flow: number, forceShow: boolean = false) => {
    if (!forceShow || flow <= 0.1) return null;
    // Normalize flow: assume 100 m3/h is max speed. Map 0-100 to 0-1 range.
    const pNorm = Math.min(1, Math.max(0.1, flow / 100));
    const durFast = (2.4 - pNorm * 1.6).toFixed(2) + 's';
    const durSlow = (3.6 - pNorm * 2.0).toFixed(2) + 's';
    const dashA = 55, gapA = 22, cycleA = dashA + gapA;
    const dashB = 30, gapB = 60, cycleB = dashB + gapB;
    const sw = Math.max(3, pipeW * 0.32);
    return (
      <g opacity="0.95">
        <path d={d} fill="none" stroke="#f0f9ff" strokeWidth={sw}
          strokeLinecap="round" strokeLinejoin="round" strokeDasharray={`${dashA} ${gapA}`} opacity="0.85">
          <animate attributeName="stroke-dashoffset" from={cycleA} to="0" dur={durFast} repeatCount="indefinite" calcMode="linear" />
        </path>
        <path d={d} fill="none" stroke="#ffffff" strokeWidth={sw * 0.45}
          strokeLinecap="round" strokeLinejoin="round" strokeDasharray={`${dashB} ${gapB}`} opacity="0.55">
          <animate attributeName="stroke-dashoffset" from={cycleB} to="0" dur={durSlow} repeatCount="indefinite" calcMode="linear" />
        </path>
      </g>
    );
  };

  const drawPipe = (d: string, w: number = pipeW, round: boolean = true) => (
    <g>
      <path d={d} fill="none" stroke={pVDark} strokeWidth={w + 3} strokeLinecap={round ? "round" : "butt"} strokeLinejoin="round" />
      <path d={d} fill="none" stroke={pDark} strokeWidth={w} strokeLinecap={round ? "round" : "butt"} strokeLinejoin="round" />
      <path d={d} fill="none" stroke={pBody} strokeWidth={w * 0.65} strokeLinecap={round ? "round" : "butt"} strokeLinejoin="round" />
      <path d={d} fill="none" stroke={pLight} strokeWidth={w * 0.2} strokeLinecap={round ? "round" : "butt"} strokeLinejoin="round" opacity={0.5} />
    </g>
  );

  // SVG Coordinates - compact layout to fit viewport
  const svgW = 1600;
  const svgH = 620;

  const tcx = 920; // Shifted left to balance packed instrument spacing
  const ty = 45;
  const tw = 340;
  const th = 190;

  const pillarY = ty + th;
  const pillarH = 200;

  // Center column (shaft)
  const shaftW = 80;

  // Inlet Pipe (comes from extreme left ground, travels up to top of tank)
  const inPipeX = tcx - shaftW / 2 + 15;
  const inPipePath = `M 10 ${pillarY + pillarH} L ${inPipeX} ${pillarY + pillarH} L ${inPipeX} ${ty}`;
  const outPipeX = tcx + shaftW / 2 - 15;
  const outPipePath = `M ${outPipeX} ${ty + th} L ${outPipeX} ${pillarY + pillarH} L ${svgW - 10} ${pillarY + pillarH}`;

  const waterHeight = th * Math.max(0, Math.min(1, ltVal / 100));
  const waterY = ty + th - waterHeight;

  // Color-coded status (matching OHT card logic)
  const levelPct = Math.min(100, Math.max(0, ltVal));
  const statusColor = levelPct >= 70
    ? 'hsl(var(--success))'
    : levelPct >= 40
      ? 'hsl(var(--warning))'
      : 'hsl(var(--destructive))';
  const statusText = levelPct >= 70 ? 'GOOD' : levelPct >= 40 ? 'MEDIUM' : levelPct > 0 ? 'LOW' : 'EMPTY';

  // Side gauge bar dimensions
  const gaugeX = tcx + tw / 2 + 30;
  const gaugeTop = ty + 5;
  const gaugeBottom = ty + th - 55;
  const gaugeH = gaugeBottom - gaugeTop;
  const gaugeFillH = (levelPct / 100) * gaugeH;

  return (
    <div className="w-full relative overflow-hidden bg-background border border-border/50 rounded-2xl p-1 md:p-3">
      {/* Blueprint Grid Background Pattern */}
      <div
        className="w-full h-full min-h-[350px]"
        style={{
          backgroundImage: 'linear-gradient(to right, hsl(var(--border)) 1px, transparent 1px), linear-gradient(to bottom, hsl(var(--border)) 1px, transparent 1px)',
          backgroundSize: '40px 40px',
          opacity: 0.3,
          position: 'absolute',
          top: 0, left: 0, right: 0, bottom: 0,
          pointerEvents: 'none',
          zIndex: 0
        }}
      />

      <div className="w-full overflow-x-auto relative z-10 pb-8 -webkit-overflow-scrolling-touch" style={{ WebkitOverflowScrolling: 'touch' }}>
        <svg width="100%" height="auto" viewBox={`0 0 ${svgW} ${svgH}`} style={{ minWidth: '600px', maxWidth: '100%' }} preserveAspectRatio="xMidYMid meet">

          <defs>
            <linearGradient id="tank-body" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#475569" />
              <stop offset="15%" stopColor="#94a3b8" />
              <stop offset="50%" stopColor="#f8fafc" />
              <stop offset="85%" stopColor="#94a3b8" />
              <stop offset="100%" stopColor="#334155" />
            </linearGradient>
            <linearGradient id="tank-water" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#38bdf8" />
              <stop offset="50%" stopColor="#0284c7" />
              <stop offset="100%" stopColor="#0369a1" />
            </linearGradient>
            <linearGradient id="concrete-pillar" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#cbd5e1" />
              <stop offset="100%" stopColor="#64748b" />
            </linearGradient>

            {/* FCV Realistic Industrial Gradients */}
            <linearGradient id="fcv-blue-body" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#38bdf8" />
              <stop offset="28%" stopColor="#0ea5e9" />
              <stop offset="68%" stopColor="#0284c7" />
              <stop offset="100%" stopColor="#0369a1" />
            </linearGradient>
            <linearGradient id="fcv-blue-flange" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#7dd3fc" />
              <stop offset="25%" stopColor="#0ea5e9" />
              <stop offset="75%" stopColor="#0284c7" />
              <stop offset="100%" stopColor="#075985" />
            </linearGradient>
            <linearGradient id="fcv-blue-dome" x1="0.2" y1="0" x2="0.8" y2="1">
              <stop offset="0%" stopColor="#bae6fd" />
              <stop offset="35%" stopColor="#0ea5e9" />
              <stop offset="80%" stopColor="#0284c7" />
              <stop offset="100%" stopColor="#075985" />
            </linearGradient>
            <linearGradient id="fcv-ss-tube" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f8fafc" />
              <stop offset="40%" stopColor="#cbd5e1" />
              <stop offset="75%" stopColor="#94a3b8" />
              <stop offset="100%" stopColor="#64748b" />
            </linearGradient>
            <linearGradient id="fcv-solenoid-coil" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#374151" />
              <stop offset="30%" stopColor="#1f2937" />
              <stop offset="75%" stopColor="#111827" />
              <stop offset="100%" stopColor="#030712" />
            </linearGradient>

            <clipPath id="tank-clip">
              {/* Contains main cylinder + bottom cone for water fill clipping */}
              <rect x={tcx - tw / 2} y={ty} width={tw} height={th - 50} />
              <path d={`M ${tcx - tw / 2} ${ty + th - 50} L ${tcx - shaftW / 2 - 10} ${ty + th} L ${tcx + shaftW / 2 + 10} ${ty + th} L ${tcx + tw / 2} ${ty + th - 50} Z`} />
            </clipPath>
          </defs>

          {/* BACKGROUND PILLARS AND CENTER SHAFT */}
          {/* Main Central Shaft */}
          <rect x={tcx - shaftW / 2} y={pillarY} width={shaftW} height={pillarH} fill="url(#concrete-pillar)" stroke="#475569" strokeWidth="2" />

          {/* Outer supporting pillars (Fixed y connection so they connect to cylinder base) */}
          <rect x={tcx - tw / 2 + 30} y={ty + th - 50} width="20" height={pillarH + 50} fill="url(#concrete-pillar)" stroke="#475569" strokeWidth="2" />
          <rect x={tcx + tw / 2 - 50} y={ty + th - 50} width="20" height={pillarH + 50} fill="url(#concrete-pillar)" stroke="#475569" strokeWidth="2" />

          {/* BRACING / CROSSBEAMS */}
          <line x1={tcx - tw / 2 + 50} y1={pillarY + pillarH * 0.3} x2={tcx - shaftW / 2} y2={pillarY + pillarH * 0.3} stroke="#475569" strokeWidth="10" />
          <line x1={tcx + shaftW / 2} y1={pillarY + pillarH * 0.3} x2={tcx + tw / 2 - 50} y2={pillarY + pillarH * 0.3} stroke="#475569" strokeWidth="10" />

          <line x1={tcx - tw / 2 + 50} y1={pillarY + pillarH * 0.7} x2={tcx - shaftW / 2} y2={pillarY + pillarH * 0.7} stroke="#475569" strokeWidth="10" />
          <line x1={tcx + shaftW / 2} y1={pillarY + pillarH * 0.7} x2={tcx + tw / 2 - 50} y2={pillarY + pillarH * 0.7} stroke="#475569" strokeWidth="10" />

          {/* GROUND */}
          <rect x={50} y={pillarY + pillarH} width={svgW - 100} height="18" fill="#334155" rx="4" />
          <rect x={70} y={pillarY + pillarH + 18} width={svgW - 140} height="8" fill="#1e293b" rx="2" opacity="0.5" />

          {/* PIPES */}
          {/* Inlet Pipe */}
          <g>
            {drawPipe(inPipePath, pipeW)}
            {drawWaterFlow(inPipePath, fInVal, fInVal > 0)}
          </g>

          {/* Outlet Pipe */}
          <g>
            {drawPipe(outPipePath, pipeW)}
            {drawWaterFlow(outPipePath, fOutVal, fOutInstalled && fOutVal > 0)}
          </g>

          <g>
            <rect x={20} y={pillarY + pillarH - 45} width="160" height="30" rx="4" fill="hsl(var(--card))" stroke="hsl(var(--border))" strokeWidth="1" opacity="0.8" />
            <text x={35} y={pillarY + pillarH - 25} textAnchor="start" fontSize="13" fontWeight="800" fill="hsl(var(--primary))">INLET (From WTP) →</text>
          </g>

          <g>
            <rect x={svgW - 180} y={pillarY + pillarH - 45} width="160" height="30" rx="4" fill="hsl(var(--card))" stroke="hsl(var(--border))" strokeWidth="1" opacity="0.8" />
            <text x={svgW - 35} y={pillarY + pillarH - 25} textAnchor="end" fontSize="13" fontWeight="800" fill="hsl(var(--accent))">OUTLET (To City) →</text>
          </g>

          {/* TANK STRUCTURE (Realistic OHT Intze Tank shape) */}
          <g>
            {/* Lower Conical Dome (Back/Base) */}
            <path d={`M ${tcx - tw / 2} ${ty + th - 50} L ${tcx - shaftW / 2 - 10} ${ty + th} L ${tcx + shaftW / 2 + 10} ${ty + th} L ${tcx + tw / 2} ${ty + th - 50} Z`} fill="url(#tank-body)" stroke="#334155" strokeWidth="2" />

            {/* Main Cylindrical Body */}
            <rect x={tcx - tw / 2} y={ty} width={tw} height={th - 50} fill="url(#tank-body)" stroke="#334155" strokeWidth="2" />

            {/* FULL WATER FILL USING CLIP-PATH */}
            {ltVal > 0 && (
              <g clipPath="url(#tank-clip)">
                <rect
                  x={tcx - tw / 2 - 10}
                  y={waterY}
                  width={tw + 20}
                  height={waterHeight}
                  fill="url(#tank-water)"
                  className="transition-all duration-1000 ease-in-out"
                />
                {/* Surface Wave Effect */}
                <path
                  d={`M ${tcx - tw / 2 - 10} ${waterY + 5} Q ${tcx - tw / 4} ${waterY - 5} ${tcx} ${waterY + 5} T ${tcx + tw / 2 + 10} ${waterY + 5} L ${tcx + tw / 2 + 10} ${waterY + 20} L ${tcx - tw / 2 - 10} ${waterY + 20} Z`}
                  fill="hsl(199 85% 65%)" opacity="0.6"
                  className="transition-all duration-1000 ease-in-out"
                >
                  <animate attributeName="d" dur="3s" repeatCount="indefinite"
                    values={`
                      M ${tcx - tw / 2 - 10} ${waterY + 5} Q ${tcx - tw / 4} ${waterY - 5} ${tcx} ${waterY + 5} T ${tcx + tw / 2 + 10} ${waterY + 5} L ${tcx + tw / 2 + 10} ${waterY + 20} L ${tcx - tw / 2 - 10} ${waterY + 20} Z;
                      M ${tcx - tw / 2 - 10} ${waterY + 5} Q ${tcx - tw / 4} ${waterY + 15} ${tcx} ${waterY + 5} T ${tcx + tw / 2 + 10} ${waterY + 5} L ${tcx + tw / 2 + 10} ${waterY + 20} L ${tcx - tw / 2 - 10} ${waterY + 20} Z;
                      M ${tcx - tw / 2 - 10} ${waterY + 5} Q ${tcx - tw / 4} ${waterY - 5} ${tcx} ${waterY + 5} T ${tcx + tw / 2 + 10} ${waterY + 5} L ${tcx + tw / 2 + 10} ${waterY + 20} L ${tcx - tw / 2 - 10} ${waterY + 20} Z
                    `}
                  />
                </path>

                {/* Shimmer reflection */}
                <rect x={tcx - tw / 4} y={ty} width={tw / 2} height={th} fill="#ffffff" opacity="0.1" />
              </g>
            )}

            {/* Tank structural lines on top of water */}
            <line x1={tcx - tw / 2} y1={ty} x2={tcx - tw / 2} y2={ty + th - 50} stroke="#475569" strokeWidth="2" />
            <line x1={tcx + tw / 2} y1={ty} x2={tcx + tw / 2} y2={ty + th - 50} stroke="#475569" strokeWidth="2" />

            {/* Top Dome */}
            <path d={`M ${tcx - tw / 2} ${ty} Q ${tcx} ${ty - 80} ${tcx + tw / 2} ${ty} Z`} fill="url(#tank-body)" stroke="#334155" strokeWidth="2" />

            {/* Walkway / Catwalk Ring Beam around the tank */}
            <rect x={tcx - tw / 2 - 16} y={ty + th - 50} width={tw + 32} height="12" rx="4" fill="#cbd5e1" stroke="#334155" strokeWidth="2" />

            {/* Railing on catwalk */}
            <line x1={tcx - tw / 2 - 12} y1={ty + th - 65} x2={tcx + tw / 2 + 12} y2={ty + th - 65} stroke="#334155" strokeWidth="2" />
            <line x1={tcx - tw / 2 - 12} y1={ty + th - 50} x2={tcx - tw / 2 - 12} y2={ty + th - 65} stroke="#334155" strokeWidth="2" />
            <line x1={tcx - tw / 4} y1={ty + th - 50} x2={tcx - tw / 4} y2={ty + th - 65} stroke="#334155" strokeWidth="2" />
            <line x1={tcx} y1={ty + th - 50} x2={tcx} y2={ty + th - 65} stroke="#334155" strokeWidth="2" />
            <line x1={tcx + tw / 4} y1={ty + th - 50} x2={tcx + tw / 4} y2={ty + th - 65} stroke="#334155" strokeWidth="2" />
            <line x1={tcx + tw / 2 + 12} y1={ty + th - 50} x2={tcx + tw / 2 + 12} y2={ty + th - 65} stroke="#334155" strokeWidth="2" />
          </g>

          {/* ===== SIDE LEVEL GAUGE BAR (Right of Tank) ===== */}
          <g>
            {/* Connection lines from tank to gauge */}
            <line x1={tcx + tw / 2} y1={gaugeTop + 5} x2={gaugeX - 4} y2={gaugeTop + 5} stroke="#64748b" strokeWidth="3" />
            <line x1={tcx + tw / 2} y1={gaugeBottom - 5} x2={gaugeX - 4} y2={gaugeBottom - 5} stroke="#64748b" strokeWidth="3" />

            {/* Gauge tube background */}
            <rect x={gaugeX} y={gaugeTop} width="18" height={gaugeH} rx="5" fill="hsl(var(--card))" stroke="hsl(var(--border))" strokeWidth="2" />

            {/* Gauge water fill */}
            {levelPct > 0 && (
              <rect
                x={gaugeX + 3}
                y={gaugeBottom - gaugeFillH}
                width="12"
                height={gaugeFillH}
                rx="3"
                fill={statusColor}
                opacity="0.85"
                className="transition-all duration-700 ease-out"
              />
            )}

            {/* Scale marks */}
            {[0, 25, 50, 75, 100].map(pct => {
              const y = gaugeBottom - (pct / 100) * gaugeH;
              return (
                <g key={pct}>
                  <line x1={gaugeX + 18} y1={y} x2={gaugeX + 26} y2={y} stroke="#64748b" strokeWidth="1.5" />
                  <text x={gaugeX + 30} y={y + 4} fontSize="11" fontWeight="700" fill="hsl(var(--muted-foreground))" fontFamily="ui-monospace, monospace">{pct}%</text>
                </g>
              );
            })}

            {/* Status badge */}
            <rect x={gaugeX - 8} y={gaugeBottom + 12} width="50" height="22" rx="6" fill={statusColor} fillOpacity="0.15" stroke={statusColor} strokeWidth="1" />
            <text x={gaugeX + 17} y={gaugeBottom + 27} textAnchor="middle" fontSize="10" fontWeight="800" fill={statusColor} fontFamily="ui-monospace, monospace">{statusText}</text>
          </g>

          {/* OHT Level Display — Embedded inside tank body as LCD panel */}
          <g>
            {/* Panel background with border */}
            <rect x={tcx - 58} y={ty + 8} width="116" height="55" rx="6" fill="hsl(var(--card))" stroke="hsl(var(--border))" strokeWidth="1.5" opacity="0.92" />
            {/* Inner LCD screen */}
            <rect x={tcx - 52} y={ty + 12} width="104" height="47" rx="4" fill="hsl(var(--background))" opacity="0.95" />

            {/* Label */}
            <text x={tcx} y={ty + 25} textAnchor="middle" fontSize="10" fontWeight="700" fill="hsl(var(--muted-foreground))" fontFamily="ui-monospace, monospace" letterSpacing="1.5px">TANK LEVEL</text>

            {/* Value */}
            <text x={tcx} y={ty + 48} textAnchor="middle" fontSize="24" fontWeight="800" fill={statusColor} fontFamily="ui-monospace, monospace">
              {ltVal.toFixed(1)}<tspan fontSize="13" fill="hsl(var(--muted-foreground))"> %</tspan>
            </text>

            {/* OHT name watermark — moved up */}
            <text x={tcx} y={ty + th / 2 + 10} textAnchor="middle" fontSize="42" fontWeight="900" fill="#0f172a" opacity="0.15">{config.title.split(' - ')[0]}</text>
          </g>

          {/* INSTRUMENTS */}

          {/* FCV (Realistic Hydraulic Diaphragm Flow Control Valve) on Inlet Pipe - Left of Flow IN */}
          {(() => {
            const fcvX = 275;
            const fcvY = pillarY + pillarH;
            const fcvOn = hasOhtData;
            const accent = fcvOn ? 'hsl(var(--success))' : 'hsl(var(--destructive))';
            const statusStroke = fcvOn ? '#10b981' : '#ef4444';
            const pilotLoopPath = `M ${fcvX - 31} ${fcvY - 12} L ${fcvX - 31} ${fcvY - 62} Q ${fcvX - 31} ${fcvY - 82} ${fcvX - 10} ${fcvY - 82} L ${fcvX + 12} ${fcvY - 82} Q ${fcvX + 32} ${fcvY - 82} ${fcvX + 32} ${fcvY - 62} L ${fcvX + 32} ${fcvY - 12}`;

            return (
              <g className="transition-all duration-500">
                {/* FCV Label */}
                <text
                  x={fcvX}
                  y={fcvY - 126}
                  textAnchor="middle"
                  fontSize="17"
                  fontWeight="900"
                  fill="hsl(var(--foreground))"
                  letterSpacing="0.8px"
                >
                  FCV
                </text>

                {/* Subtle drop shadow under valve body */}
                <ellipse cx={fcvX} cy={fcvY + 23} rx={44} ry={5} fill="#0f172a" opacity="0.2" />

                {/* Contoured Y-pattern / Curved Globe Chamber */}
                <path
                  d={`M ${fcvX - 42} ${fcvY - 14}
                      C ${fcvX - 28} ${fcvY - 14}, ${fcvX - 24} ${fcvY - 26}, ${fcvX - 18} ${fcvY - 26}
                      L ${fcvX + 18} ${fcvY - 26}
                      C ${fcvX + 24} ${fcvY - 26}, ${fcvX + 28} ${fcvY - 14}, ${fcvX + 42} ${fcvY - 14}
                      L ${fcvX + 42} ${fcvY + 14}
                      C ${fcvX + 26} ${fcvY + 14}, ${fcvX + 22} ${fcvY + 22}, ${fcvX + 6} ${fcvY + 22}
                      L ${fcvX - 6} ${fcvY + 22}
                      C ${fcvX - 22} ${fcvY + 22}, ${fcvX - 26} ${fcvY + 14}, ${fcvX - 42} ${fcvY + 14} Z`}
                  fill="url(#fcv-blue-body)"
                  stroke="#075985"
                  strokeWidth="1.5"
                />
                {/* Specular highlight along upper body contour */}
                <path
                  d={`M ${fcvX - 32} ${fcvY - 10} Q ${fcvX} ${fcvY - 17} ${fcvX + 32} ${fcvY - 10}`}
                  fill="none"
                  stroke="#bae6fd"
                  strokeWidth="2"
                  strokeLinecap="round"
                  opacity="0.45"
                />

                {/* Left & Right Wide Circular Bolted Flanges */}
                <g>
                  {/* Left Flange */}
                  <rect x={fcvX - 52} y={fcvY - 21} width={11} height={42} rx={3} fill="url(#fcv-blue-flange)" stroke="#075985" strokeWidth="1.5" />
                  <rect x={fcvX - 49} y={fcvY - 18} width={2.5} height={36} rx={1} fill="#bae6fd" opacity="0.4" />
                  {/* Left Hex Bolts & Nuts */}
                  {[-15, -5, 5, 15].map((dy, idx) => (
                    <g key={`lb-${idx}`}>
                      <rect x={fcvX - 55} y={fcvY + dy - 2.2} width={4} height={4.4} rx={0.8} fill="#cbd5e1" stroke="#475569" strokeWidth="0.7" />
                      <rect x={fcvX - 41} y={fcvY + dy - 2.2} width={3.5} height={4.4} rx={0.8} fill="#94a3b8" stroke="#475569" strokeWidth="0.7" />
                    </g>
                  ))}

                  {/* Right Flange */}
                  <rect x={fcvX + 41} y={fcvY - 21} width={11} height={42} rx={3} fill="url(#fcv-blue-flange)" stroke="#075985" strokeWidth="1.5" />
                  <rect x={fcvX + 43.5} y={fcvY - 18} width={2.5} height={36} rx={1} fill="#bae6fd" opacity="0.4" />
                  {/* Right Hex Bolts & Nuts */}
                  {[-15, -5, 5, 15].map((dy, idx) => (
                    <g key={`rb-${idx}`}>
                      <rect x={fcvX + 51} y={fcvY + dy - 2.2} width={4} height={4.4} rx={0.8} fill="#cbd5e1" stroke="#475569" strokeWidth="0.7" />
                      <rect x={fcvX + 37.5} y={fcvY + dy - 2.2} width={3.5} height={4.4} rx={0.8} fill="#94a3b8" stroke="#475569" strokeWidth="0.7" />
                    </g>
                  ))}
                </g>

                {/* Wide Flat Rectangular-Chamfered Bolted Bonnet Flange */}
                <polygon
                  points={`${fcvX - 28},${fcvY - 34} ${fcvX + 28},${fcvY - 34} ${fcvX + 31},${fcvY - 28} ${fcvX + 28},${fcvY - 24} ${fcvX - 28},${fcvY - 24} ${fcvX - 31},${fcvY - 28}`}
                  fill="url(#fcv-blue-flange)"
                  stroke="#075985"
                  strokeWidth="1.4"
                />
                {/* 4 Visible Corner Hex Bolts on Bonnet Flange */}
                {[-23, -10, 10, 23].map((dx, idx) => (
                  <g key={`bb-${idx}`}>
                    <rect x={fcvX + dx - 3} y={fcvY - 37.5} width={6} height={3.5} rx={0.8} fill="#e2e8f0" stroke="#475569" strokeWidth="0.8" />
                    <rect x={fcvX + dx - 2.5} y={fcvY - 24} width={5} height={2.5} rx={0.6} fill="#94a3b8" stroke="#475569" strokeWidth="0.7" />
                  </g>
                ))}

                {/* Domed Circular Diaphragm Cover (Bonnet) */}
                <path
                  d={`M ${fcvX - 25} ${fcvY - 34}
                      C ${fcvX - 25} ${fcvY - 58}, ${fcvX - 13} ${fcvY - 66}, ${fcvX} ${fcvY - 66}
                      C ${fcvX + 13} ${fcvY - 66}, ${fcvX + 25} ${fcvY - 58}, ${fcvX + 25} ${fcvY - 34} Z`}
                  fill="url(#fcv-blue-dome)"
                  stroke="#075985"
                  strokeWidth="1.5"
                />
                {/* Bonnet casting rim & concentric highlight */}
                <path
                  d={`M ${fcvX - 17} ${fcvY - 40} C ${fcvX - 16} ${fcvY - 54}, ${fcvX - 8} ${fcvY - 60}, ${fcvX} ${fcvY - 60}`}
                  fill="none"
                  stroke="#e0f2fe"
                  strokeWidth="2"
                  strokeLinecap="round"
                  opacity="0.55"
                />
                <rect x={fcvX - 7} y={fcvY - 70} width={14} height={5} rx={1.5} fill="#0284c7" stroke="#075985" strokeWidth="1" />

                {/* Brushed Stainless Steel Pilot Tubing Loop */}
                <g>
                  {/* Outer dark edge */}
                  <path d={pilotLoopPath} fill="none" stroke="#475569" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
                  {/* Metallic stainless tube */}
                  <path d={pilotLoopPath} fill="none" stroke="url(#fcv-ss-tube)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                  {/* Top specular sheen */}
                  <path d={pilotLoopPath} fill="none" stroke="#f8fafc" strokeWidth="0.9" strokeLinecap="round" strokeLinejoin="round" opacity="0.65" />

                  {/* Animated pilot pressure shimmer when ON */}
                  {fcvOn && (
                    <path
                      d={pilotLoopPath}
                      fill="none"
                      stroke="#38bdf8"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeDasharray="10 18"
                      opacity="0.8"
                    >
                      <animate attributeName="stroke-dashoffset" from="28" to="0" dur="1.4s" repeatCount="indefinite" calcMode="linear" />
                    </path>
                  )}

                  {/* Left & Right Compression Hex Fittings on Body Ports */}
                  <rect x={fcvX - 35} y={fcvY - 16} width={8} height={7} rx={1} fill="#cbd5e1" stroke="#475569" strokeWidth="0.9" />
                  <rect x={fcvX + 27} y={fcvY - 16} width={8} height={7} rx={1} fill="#cbd5e1" stroke="#475569" strokeWidth="0.9" />

                  {/* Center T-Fitting / Inline Check Union atop Bonnet Dome */}
                  <rect x={fcvX - 5} y={fcvY - 82} width={10} height={13} rx={1.5} fill="#cbd5e1" stroke="#475569" strokeWidth="1" />
                  <rect x={fcvX - 10} y={fcvY - 86} width={20} height={8} rx={1.5} fill="#e2e8f0" stroke="#475569" strokeWidth="1" />
                  <line x1={fcvX - 4} y1={fcvY - 86} x2={fcvX - 4} y2={fcvY - 78} stroke="#64748b" strokeWidth="0.8" />
                  <line x1={fcvX + 4} y1={fcvY - 86} x2={fcvX + 4} y2={fcvY - 78} stroke="#64748b" strokeWidth="0.8" />

                  {/* Compact Metallic Needle / Isolation Valve with T-handle on Left Tubing Shoulder */}
                  <g transform={`translate(${fcvX - 24}, ${fcvY - 80})`}>
                    <rect x={-4} y={-4} width={8} height={8} rx={1.5} fill="#94a3b8" stroke="#475569" strokeWidth="0.9" />
                    <rect x={-1.5} y={-10} width={3} height={6} fill="#cbd5e1" stroke="#475569" strokeWidth="0.7" />
                    <rect x={-7} y={-12} width={14} height={3} rx={1.2} fill="#64748b" stroke="#334155" strokeWidth="0.8" />
                  </g>
                </g>

                {/* Compact Matte Black Solenoid Pilot Actuator (NO text/logo/QR) */}
                <g>
                  {/* Stainless/Brass Hex Pilot Block */}
                  <rect x={fcvX + 16} y={fcvY - 86} width={13} height={8} rx={1.5} fill="#cbd5e1" stroke="#475569" strokeWidth="0.9" />
                  <rect x={fcvX + 19} y={fcvY - 91} width={7} height={6} rx={1} fill="#94a3b8" stroke="#475569" strokeWidth="0.8" />

                  {/* Neat, subtle red & black wire leads tucked toward bonnet edge */}
                  <path
                    d={`M ${fcvX + 17} ${fcvY - 94} Q ${fcvX + 9} ${fcvY - 89} ${fcvX + 11} ${fcvY - 68}`}
                    fill="none"
                    stroke="#dc2626"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />
                  <path
                    d={`M ${fcvX + 19} ${fcvY - 93} Q ${fcvX + 12} ${fcvY - 87} ${fcvX + 13} ${fcvY - 68}`}
                    fill="none"
                    stroke="#1e293b"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                  />

                  {/* Black Matte Solenoid Coil */}
                  <rect
                    x={fcvX + 12}
                    y={fcvY - 114}
                    width={21}
                    height={23}
                    rx={3}
                    fill="url(#fcv-solenoid-coil)"
                    stroke="#030712"
                    strokeWidth="1.2"
                  />
                  {/* Crisp top rim highlight */}
                  <line x1={fcvX + 14} y1={fcvY - 112} x2={fcvX + 31} y2={fcvY - 112} stroke="#6b7280" strokeWidth="1" strokeLinecap="round" opacity="0.7" />
                  {/* Metallic top plunger nut */}
                  <rect x={fcvX + 18.5} y={fcvY - 118} width={8} height={4} rx={1} fill="#cbd5e1" stroke="#475569" strokeWidth="0.8" />

                  {/* Solenoid Cap Status LED */}
                  {fcvOn && (
                    <circle cx={fcvX + 22.5} cy={fcvY - 103} r="6.5" fill="#10b981" opacity="0.32">
                      <animate attributeName="r" values="4.5;8;4.5" dur="1.8s" repeatCount="indefinite" />
                      <animate attributeName="opacity" values="0.45;0.12;0.45" dur="1.8s" repeatCount="indefinite" />
                    </circle>
                  )}
                  <circle
                    cx={fcvX + 22.5}
                    cy={fcvY - 103}
                    r="3.2"
                    fill={accent}
                    stroke="#111827"
                    strokeWidth="1"
                    className="transition-colors duration-500"
                  />
                </g>

                {/* Flange Throat Flow / Shut Indicator */}
                {fcvOn ? (
                  <g>
                    <line
                      x1={fcvX - 34}
                      y1={fcvY}
                      x2={fcvX + 34}
                      y2={fcvY}
                      stroke="#67e8f9"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeDasharray="7 8"
                      opacity="0.95"
                    >
                      <animate attributeName="stroke-dashoffset" from="15" to="0" dur="0.85s" repeatCount="indefinite" calcMode="linear" />
                    </line>
                    <path
                      d={`M ${fcvX + 14} ${fcvY - 5} L ${fcvX + 21} ${fcvY} L ${fcvX + 14} ${fcvY + 5}`}
                      fill="none"
                      stroke="#a5f3fc"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                ) : (
                  <g>
                    {/* Crisp red shut indicator bar across throat */}
                    <rect
                      x={fcvX - 4}
                      y={fcvY - 14}
                      width={8}
                      height={28}
                      rx={2}
                      fill="#ef4444"
                      stroke="#991b1b"
                      strokeWidth="1.2"
                    />
                    <line
                      x1={fcvX - 11}
                      y1={fcvY - 7}
                      x2={fcvX + 11}
                      y2={fcvY + 7}
                      stroke="#fca5a5"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </g>
                )}

                {/* Status Pill Badge below valve */}
                <g transform={`translate(${fcvX}, ${fcvY + 46})`}>
                  <rect
                    x={-45}
                    y={-12}
                    width={90}
                    height={24}
                    rx={12}
                    fill={fcvOn ? 'hsl(142 71% 45% / 0.14)' : 'hsl(0 84% 60% / 0.14)'}
                    stroke={statusStroke}
                    strokeWidth="1.5"
                    className="transition-all duration-500"
                  />
                  <circle cx={-29} cy={0} r={3.5} fill={accent}>
                    {fcvOn && (
                      <animate attributeName="opacity" values="1;0.4;1" dur="1.8s" repeatCount="indefinite" />
                    )}
                  </circle>
                  <text
                    x={6}
                    y={4}
                    textAnchor="middle"
                    fontSize="10.5"
                    fontWeight="800"
                    fill={accent}
                    fontFamily="ui-monospace, monospace"
                    letterSpacing="0.5px"
                  >
                    {fcvOn ? 'ON · OPEN' : 'OFF · SHUT'}
                  </text>
                </g>
              </g>
            );
          })()}

          {/* Flow IN METER (On the inlet pipe) */}
          {(() => {
            const efmX = 455;
            const efmY = pillarY + pillarH;
            const hTop = efmY - 120;
            const hW = 110, hH = 65, nW = 28;

            return (
              <g>
                <text x={efmX} y={hTop - 18} textAnchor="middle" fontSize="18" fontWeight="900" fill="hsl(var(--foreground))" letterSpacing="0.5px">Flow IN</text>

                <polygon points={`${efmX - hW / 2 + 8},${hTop} ${efmX + hW / 2 - 8},${hTop} ${efmX + hW / 2},${hTop + 16} ${efmX - hW / 2},${hTop + 16}`} fill="hsl(199 89% 48% / 0.85)" stroke="hsl(var(--border))" strokeWidth="1.5" />
                <rect x={efmX - hW / 2} y={hTop + 16} width={hW} height={hH} rx={8} fill="hsl(199 89% 48% / 0.9)" stroke="hsl(var(--border))" strokeWidth="1.5" />

                <rect x={efmX - 45} y={hTop + 30} width={90} height={40} rx="4" fill="hsl(var(--secondary))" stroke="hsl(var(--border))" strokeWidth="1" />
                <rect x={efmX - 42} y={hTop + 33} width={84} height={34} rx="3" fill="hsl(142 71% 45% / 0.1)" />
                <text x={efmX} y={hTop + 57} textAnchor="middle" fill="hsl(var(--foreground))" style={{ fontSize: '18px', fontFamily: "ui-monospace, monospace", fontWeight: 800 }}>{fInVal.toFixed(2)}</text>

                <rect x={efmX - nW / 2} y={hTop + 16 + hH} width={nW} height={efmY - (hTop + 16 + hH) - 10} fill="#64748b" stroke="#475569" strokeWidth="1" />
                <rect x={efmX - nW / 2 - 6} y={efmY - 16} width={nW + 12} height={10} rx={3} fill={pVDark} stroke={pVDark} strokeWidth="1.5" />

                <g>
                  <rect x={efmX - 95} y={efmY + 40} width={190} height={95} rx={12} fill="hsl(199 89% 48% / 0.06)" stroke="hsl(199 89% 48% / 0.5)" strokeWidth="1.5" style={{ filter: 'drop-shadow(0 6px 10px rgba(0,0,0,0.12))' }} />
                  <text x={efmX} y={efmY + 61} textAnchor="middle" fontSize="13" fontWeight="800" fill="hsl(199 89% 55%)" letterSpacing="1px">
                    FLOW RATE
                  </text>
                  <text x={efmX} y={efmY + 87} textAnchor="middle" fontSize="26" fontWeight="900" fill="hsl(var(--foreground))" fontFamily="ui-monospace">{fInVal.toFixed(1)} <tspan fontSize="13" fill="hsl(var(--muted-foreground))" fontWeight="600">m³/h</tspan></text>

                  <rect x={efmX - 75} y={efmY + 99} width={150} height="7" rx="3" fill="hsl(199 89% 48% / 0.2)" />
                  <rect x={efmX - 75} y={efmY + 99} width={150 * Math.min(1, fInVal / 50)} height="7" rx="3" fill="hsl(199 89% 48%)" className="transition-all duration-500" />

                  <text x={efmX} y={efmY + 123} textAnchor="middle" fontSize="12" fontWeight="800" fill="hsl(199 89% 55% / 0.8)">
                    TOTALIZER: {`${totVal.toLocaleString()} m³`}
                  </text>
                </g>
              </g>
            );
          })()}

          {/* Pressure Meter on Inlet (PT) - Shifted right */}
          <g>
            <path d={`M 645 ${pillarY + pillarH} L 645 ${pillarY + pillarH - 40}`} fill="none" stroke="#475569" strokeWidth="6" />
            <circle cx={645} cy={pillarY + pillarH} r="6" fill="#475569" />
            <CircularGauge cx={645} cy={pillarY + pillarH - 100} r={55} value={ptVal} min={0} max={10} label="PT Inlet" unit="Bar" />
          </g>

        </svg>
      </div>

    </div>
  );
};

export default OhtProcessSimulation;
