"use client";

import { useState, useSyncExternalStore } from "react";
import type { DepthLevel, LayerState, ProbePoint } from "./OceanViewer";
import DepthProfile from "./charts/DepthProfile";
import TimeSeries from "./charts/TimeSeries";
import TSDiagram from "./charts/TSDiagram";

interface Props {
  layers: LayerState;
  probePoint: ProbePoint | null;
  hoverPoint: ProbePoint | null;
  depth: DepthLevel;
  currentTime: string | null;
  availableTimes: string[];
  datasetName?: string;
  onGoToLocation?: (lon: number, lat: number) => void;
  // Controls the collapsible bottom sheet below the `md` breakpoint — on
  // desktop the chart strip is always shown and these are ignored.
  mobileOpen?: boolean;
  onMobileOpenChange?: (open: boolean) => void;
}

type MobileTab = "depth" | "time" | "ts";

// Tailwind's `md` breakpoint, where all three charts show side by side.
const DESKTOP_QUERY = "(min-width: 48rem)";

function subscribeToDesktop(onChange: () => void) {
  const query = window.matchMedia(DESKTOP_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function useIsDesktop(): boolean {
  return useSyncExternalStore(
    subscribeToDesktop,
    () => window.matchMedia(DESKTOP_QUERY).matches,
    () => true
  );
}

function formatCoord(p: ProbePoint | null): string {
  if (!p) return "";
  const lat = `${Math.abs(p.lat).toFixed(4)}°${p.lat >= 0 ? "N" : "S"}`;
  const lon = `${Math.abs(p.lon).toFixed(4)}°${p.lon >= 0 ? "E" : "W"}`;
  return `${lat}, ${lon}`;
}

// Strips anything that can't be part of a signed decimal as the user types,
// rather than validating after the fact — a leading "-" and a single "."
// are kept, everything else (letters, extra dots/minuses) is dropped.
function sanitizeNumericInput(raw: string): string {
  const negative = raw.trim().startsWith("-");
  const digitsAndDot = raw.replace(/[^0-9.]/g, "");
  const firstDot = digitsAndDot.indexOf(".");
  const deduped =
    firstDot === -1
      ? digitsAndDot
      : digitsAndDot.slice(0, firstDot + 1) + digitsAndDot.slice(firstDot + 1).replace(/\./g, "");
  return (negative ? "-" : "") + deduped;
}

export default function BottomPanel({
  layers,
  probePoint,
  hoverPoint,
  depth,
  currentTime,
  availableTimes,
  datasetName,
  onGoToLocation,
  mobileOpen = false,
  onMobileOpenChange,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [editLat, setEditLat] = useState("");
  const [editLon, setEditLon] = useState("");
  const [mobileTab, setMobileTab] = useState<MobileTab>("depth");

  // Charts fetch whenever they have a point, so only give it to the ones on
  // screen; a hidden chart loads once its tab is opened.
  const isDesktop = useIsDesktop();
  const pointFor = (tab: MobileTab) =>
    isDesktop || (mobileOpen && mobileTab === tab) ? probePoint : null;

  const startEditing = () => {
    const base = hoverPoint ?? probePoint;
    setEditLat(base ? base.lat.toFixed(4) : "");
    setEditLon(base ? base.lon.toFixed(4) : "");
    setEditing(true);
  };

  const cancelEditing = () => setEditing(false);

  const submitEditing = () => {
    const lat = parseFloat(editLat);
    const lon = parseFloat(editLon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return;
    }
    onGoToLocation?.(lon, lat);
    setEditing(false);
  };

  const coordBar = (
    <div
      className="flex items-center justify-end gap-1.5 shrink-0 px-3 py-1 border-b border-[#2d3748] text-[10px] font-mono text-slate-400"
      onDoubleClick={editing ? undefined : startEditing}
      title={editing ? undefined : "Double-click to go to a coordinate"}
    >
      {editing ? (
        <>
          <input
            autoFocus
            type="text"
            inputMode="decimal"
            value={editLat}
            onChange={(e) => setEditLat(sanitizeNumericInput(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitEditing();
              if (e.key === "Escape") cancelEditing();
            }}
            placeholder="Lat"
            aria-label="Latitude"
            className="w-[4.5rem] bg-[#0f1117] border border-[#2d3748] rounded px-1.5 py-0.5 text-slate-200 focus:outline-none focus:border-blue-500"
          />
          <input
            type="text"
            inputMode="decimal"
            value={editLon}
            onChange={(e) => setEditLon(sanitizeNumericInput(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitEditing();
              if (e.key === "Escape") cancelEditing();
            }}
            placeholder="Lon"
            aria-label="Longitude"
            className="w-[4.5rem] bg-[#0f1117] border border-[#2d3748] rounded px-1.5 py-0.5 text-slate-200 focus:outline-none focus:border-blue-500"
          />
          <button
            onClick={submitEditing}
            className="px-2 py-0.5 rounded bg-blue-600 text-white hover:bg-blue-500"
          >
            OK
          </button>
          <button
            onClick={cancelEditing}
            aria-label="Cancel"
            className="text-slate-500 hover:text-slate-300 text-sm leading-none px-0.5"
          >
            ×
          </button>
        </>
      ) : (
        hoverPoint && (
          <>
            <span className="uppercase tracking-widest text-slate-600">COORDINATES </span>
            <span className="text-slate-300">{formatCoord(hoverPoint)}</span>
          </>
        )
      )}
    </div>
  );

  // Handle bar — mobile only. Tapping it opens/closes the bottom sheet so
  // the map keeps most of the screen by default on phones.
  const mobileHandle = (
    <button
      type="button"
      onClick={() => onMobileOpenChange?.(!mobileOpen)}
      aria-expanded={mobileOpen}
      className="md:hidden flex items-center justify-center gap-2 h-9 shrink-0 text-slate-400 hover:text-slate-200"
    >
      <span className="w-8 h-1 rounded-full bg-slate-600" />
      <span className="text-[10px] uppercase tracking-widest">{mobileOpen ? "Hide charts" : "Charts"}</span>
      <svg
        xmlns="http://www.w3.org/2000/svg"
        className={`w-3 h-3 transition-transform ${mobileOpen ? "rotate-180" : ""}`}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      >
        <polyline points="6,9 12,15 18,9" />
      </svg>
    </button>
  );

  const sheetHeightClass = mobileOpen ? "h-64 md:h-56" : "h-9 md:h-56";

  if (layers.seaSurfaceHeight) {
    return (
      <div className={`shrink-0 bg-[#0f1117] border-t border-[#2d3748] flex flex-col transition-[height] duration-200 ${sheetHeightClass}`}>
        {mobileHandle}
        <div className={`${mobileOpen ? "flex" : "hidden"} md:flex flex-col flex-1 min-h-0`}>
          {coordBar}
          <div className="flex flex-1 min-h-0 items-center justify-center px-6 text-center">
            <div>
              <p className="text-[10px] font-semibold tracking-widest text-slate-500 uppercase">
                Sea Surface Height
              </p>
              <p className="mt-2 text-sm text-slate-300">Depth-based charts are disabled for the zeta overlay.</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Pick primary variable for profile/timeseries
  const primaryLayer = layers.velocity
    ? "u"
    : !layers.temperature && layers.salinity
    ? "salinity"
    : "temperature";
  const layer = primaryLayer;
  const label =
    primaryLayer === "salinity"
      ? "Salinity (PSU)"
      : primaryLayer === "u"
      ? "Velocity (m/s)"
      : "Temp (°C)";
  const depthSubtitle =
    primaryLayer === "salinity"
      ? "Salinity vs depth"
      : primaryLayer === "u"
      ? "U & V velocity vs depth"
      : "Temp vs depth";
  const timeSubtitle =
    primaryLayer === "salinity"
      ? "Surface salinity · 72h"
      : primaryLayer === "u"
      ? "Surface velocity · 72h"
      : "Surface temp · 72h";

  const TABS: { key: MobileTab; label: string }[] = [
    { key: "depth", label: "Depth Profile" },
    { key: "time", label: "Time Series" },
    { key: "ts", label: "T-S Diagram" },
  ];

  return (
    <div className={`shrink-0 bg-[#0f1117] border-t border-[#2d3748] flex flex-col transition-[height] duration-200 ${sheetHeightClass}`}>
      {mobileHandle}
      <div className={`${mobileOpen ? "flex" : "hidden"} md:flex flex-col flex-1 min-h-0`}>
        {coordBar}

        {/* Mobile tab switcher — desktop shows all three charts side by side instead */}
        <div className="md:hidden flex shrink-0 gap-1 px-2 py-1.5 border-b border-[#2d3748]">
          {TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setMobileTab(tab.key)}
              className={`flex-1 text-[10px] font-medium px-2 py-1 rounded-md transition-colors ${
                mobileTab === tab.key
                  ? "bg-white/10 text-white"
                  : "text-slate-500 hover:text-slate-300"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-3 md:divide-x divide-[#2d3748]">
          {/* Depth Profile */}
          <div className={`${mobileTab === "depth" ? "flex" : "hidden"} md:flex flex-col min-h-0`}>
            <div className="px-3 pt-2 pb-1 shrink-0">
              <p className="hidden md:block text-[9px] font-semibold tracking-widest text-slate-500 uppercase">
                Depth Profile
              </p>
              <p className="text-xs font-medium text-slate-300">
                {primaryLayer === "u" ? (
                  <><span style={{ color: "#ef4444" }}>U</span> &amp; <span style={{ color: "#60a5fa" }}>V</span> velocity vs depth</>
                ) : depthSubtitle}
              </p>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <DepthProfile
                probePoint={pointFor("depth")}
                currentTime={currentTime}
                layer={layer}
                label={label}
                datasetName={datasetName}
              />
            </div>
          </div>

          {/* Time Series */}
          <div className={`${mobileTab === "time" ? "flex" : "hidden"} md:flex flex-col min-h-0`}>
            <div className="px-3 pt-2 pb-1 shrink-0">
              <p className="hidden md:block text-[9px] font-semibold tracking-widest text-slate-500 uppercase">
                Time Series
              </p>
              <p className="text-xs font-medium text-slate-300">
                {primaryLayer === "u" ? (
                  <><span style={{ color: "#ef4444" }}>U</span> &amp; <span style={{ color: "#60a5fa" }}>V</span> velocity · 72h</>
                ) : timeSubtitle}
              </p>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <TimeSeries
                probePoint={pointFor("time")}
                depth={depth}
                availableTimes={availableTimes}
                layer={layer}
                label={label}
                layer2={primaryLayer === "u" ? "v" : undefined}
                label2={primaryLayer === "u" ? "V (m/s)" : undefined}
                datasetName={datasetName}
              />
            </div>
          </div>

          {/* T-S Diagram */}
          <div className={`${mobileTab === "ts" ? "flex" : "hidden"} md:flex flex-col min-h-0`}>
            <div className="px-3 pt-2 pb-1 shrink-0">
              <p className="hidden md:block text-[9px] font-semibold tracking-widest text-slate-500 uppercase">
                T-S Diagram
              </p>
              <p className="text-xs font-medium text-slate-300">Water mass · all depths</p>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <TSDiagram probePoint={pointFor("ts")} currentTime={currentTime} datasetName={datasetName} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
