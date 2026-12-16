"use client";

import type { DepthLevel, LayerState } from "./OceanViewer";
import Depth from "./Depth";
import TimeStep from "./TimeStep";

const LAYER_CONFIG: { key: keyof LayerState; label: string; color: string; unit: string }[] = [
  { key: "temperature", label: "Temperature", color: "#f59e0b", unit: "°C" },
  { key: "salinity",    label: "Salinity",    color: "#60a5fa", unit: "PSU" },
  { key: "velocity",    label: "Velocity",    color: "#34d399", unit: "m/s" },
  { key: "seaSurfaceHeight", label: "Sea Surface Height", color: "#22d3ee", unit: "m" },
];

interface Props {
  layers: LayerState;
  depth: DepthLevel;
  timeIndex: number;
  availableTimes: string[];
  currentTime?: string | null;
  particlesEnabled: boolean;
  particleSpeed: number;
  velocityParticlesAvailable?: boolean | null;
  modelRunTime?: string | null;
  disabledLayers?: (keyof LayerState)[];
  // Left out of the list entirely (the dataset has no such layer).
  hiddenLayers?: (keyof LayerState)[];
  isOpen?: boolean;
  onClose?: () => void;
  onLayerToggle: (key: keyof LayerState, value: boolean) => void;
  // Pointer/focus is on a layer button (null when it leaves).
  onLayerHover?: (key: keyof LayerState | null) => void;
  onDepthChange: (d: DepthLevel) => void;
  onTimeIndexChange: (i: number) => void;
  frameReady?: boolean;
  onPlayingChange?: (playing: boolean) => void;
  onParticlesEnabledChange: (enabled: boolean) => void;
  onParticleSpeedChange: (speed: number) => void;
}

export default function LayersPanel({
  layers,
  depth,
  timeIndex,
  availableTimes,
  particlesEnabled,
  particleSpeed,
  velocityParticlesAvailable,
  modelRunTime,
  disabledLayers,
  hiddenLayers,
  isOpen = false,
  onClose,
  onLayerToggle,
  onLayerHover,
  onDepthChange,
  onTimeIndexChange,
  frameReady,
  onPlayingChange,
  onParticlesEnabledChange,
  onParticleSpeedChange,
}: Props) {
  return (
    <>
      {/* Backdrop — mobile only, closes the drawer on tap.
          z-index has to clear the map's own overlays (legend, basemap
          picker, flow-particle canvas), which are pinned to z-[10010]
          to sit above deck.gl's canvas — plain z-30/z-40 would leave the
          drawer rendering underneath them since none of these are
          confined to their own stacking context. */}
      {isOpen && (
        <div
          className="md:hidden fixed inset-0 z-[10015] bg-black/50"
          onClick={onClose}
          aria-hidden="true"
        />
      )}

      <aside
        className={`absolute md:static inset-y-0 left-0 z-[10020] shrink-0 bg-[#1a1f2e] border-r border-[#2d3748] flex flex-col gap-6 p-4 overflow-y-auto
          w-[85%] max-w-[320px] md:max-w-none md:w-[max(320px,16%)]
          transition-transform duration-200 ease-in-out
          ${isOpen ? "translate-x-0" : "-translate-x-full"} md:translate-x-0`}
      >
        {/* Close button — mobile only */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close layers menu"
          className="md:hidden self-end -mr-2 -mt-2 p-1.5 rounded text-slate-400 hover:text-slate-200 hover:bg-white/10"
        >
          <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>

      {/* LAYERS */}
      <section>
        <div style={{ fontSize: 9, letterSpacing: "0.1em", textTransform: "uppercase", color: "rgba(255,255,255,0.28)", marginBottom: 10 }}>
          overlay
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 3, background: "rgba(0,0,0,0.25)", borderRadius: 10, padding: 3 }}>
          {LAYER_CONFIG.filter(({ key }) => !hiddenLayers?.includes(key)).map(({ key, label, color, unit }) => {
            const isActive = layers[key];
            const isDisabled = disabledLayers?.includes(key) ?? false;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={isActive}
                disabled={isDisabled}
                onClick={() => onLayerToggle(key, true)}
                onPointerEnter={() => onLayerHover?.(key)}
                onPointerLeave={() => onLayerHover?.(null)}
                onFocus={() => onLayerHover?.(key)}
                onBlur={() => onLayerHover?.(null)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  border: "none",
                  padding: "7px 10px",
                  borderRadius: 8,
                  cursor: isDisabled ? "not-allowed" : "pointer",
                  textAlign: "left",
                  background: isActive && !isDisabled ? "rgba(255,255,255,0.1)" : "transparent",
                  opacity: isDisabled ? 0.4 : 1,
                  transition: "background 0.15s",
                }}
              >
                <span style={{
                  width: 7, height: 7, borderRadius: "50%", background: isDisabled ? "rgba(255,255,255,0.3)" : color, flexShrink: 0,
                  boxShadow: isActive && !isDisabled ? `0 0 6px ${color}` : "none",
                  transition: "box-shadow 0.2s",
                }} />
                <span style={{
                  fontSize: 12, fontWeight: isActive && !isDisabled ? 500 : 400, flex: 1,
                  color: isActive && !isDisabled ? "#fff" : "rgba(255,255,255,0.4)",
                  transition: "color 0.15s",
                }}>
                  {label}{isDisabled ? " (disabled)" : ""}
                </span>
                {isActive && !isDisabled && (
                  <span style={{ fontSize: 10, color: "rgba(255,255,255,0.35)" }}>{unit}</span>
                )}
              </button>
            );
          })}
        </div>
      </section>

      {/* PARTICLES (velocity layer only) */}
      {layers.velocity && (
        <section>
          <div style={{ fontSize: 9, letterSpacing: "0.1em", textTransform: "uppercase", color: "rgba(255,255,255,0.28)", marginBottom: 10 }}>
            flow particles
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, background: "rgba(0,0,0,0.25)", borderRadius: 10, padding: "10px 12px" }}>
            <button
              type="button"
              aria-pressed={particlesEnabled}
              disabled={velocityParticlesAvailable === false}
              onClick={() => {
                if (velocityParticlesAvailable !== false) {
                  onParticlesEnabledChange(!particlesEnabled);
                }
              }}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                width: "100%",
                border: "none",
                background: "transparent",
                cursor: velocityParticlesAvailable === false ? "not-allowed" : "pointer",
                padding: 0,
                opacity: velocityParticlesAvailable === false ? 0.55 : 1,
              }}
            >
              <span style={{ fontSize: 12, color: particlesEnabled ? "#fff" : "rgba(255,255,255,0.4)" }}>
                Show particles
              </span>
              <span
                style={{
                  width: 32,
                  height: 18,
                  borderRadius: 999,
                  background: particlesEnabled ? "#34d399" : "rgba(255,255,255,0.15)",
                  position: "relative",
                  transition: "background 0.15s",
                  flexShrink: 0,
                }}
              >
                <span
                  style={{
                    position: "absolute",
                    top: 2,
                    left: particlesEnabled ? 16 : 2,
                    width: 14,
                    height: 14,
                    borderRadius: "50%",
                    background: "#fff",
                    transition: "left 0.15s",
                  }}
                />
              </span>
            </button>

            {velocityParticlesAvailable === false && (
              <p style={{ fontSize: 10, color: "rgba(255,255,255,0.6)", lineHeight: 1.4 }}>
                Particles unavailable for this dataset (missing u/v vector arrays).
              </p>
            )}

            {/* Speed control hidden — particle speed is kept constant (see OceanViewer's
                INITIAL_STATE.particleSpeed). Re-enable this block to expose the slider again.
            <div style={{ opacity: particlesEnabled ? 1 : 0.4 }}>
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                <span style={{ fontSize: 11, color: "rgba(255,255,255,0.5)" }}>Speed</span>
                <span style={{ fontSize: 11, color: "rgba(255,255,255,0.5)" }}>{particleSpeed.toFixed(2)}x</span>
              </div>
              <input
                type="range"
                min={0.25}
                max={3}
                step={0.25}
                value={particleSpeed}
                disabled={!particlesEnabled}
                onChange={(e) => onParticleSpeedChange(Number(e.target.value))}
                style={{ width: "100%" }}
              />
            </div>
            */}
          </div>
        </section>
      )}

      {/* DEPTH */}
      {!layers.seaSurfaceHeight && (
        <section>
          <h3 className="text-[10px] font-semibold tracking-widest text-slate-500 uppercase mb-3">
            {/* Select Depth */}
          </h3>
          <Depth depth={depth} onDepthChange={onDepthChange} />
        </section>
      )}

      {/* TIME STEP */}
      <section>
        <TimeStep
          timeIndex={timeIndex}
          availableTimes={availableTimes}
          depth={depth}
          disableDepth={layers.seaSurfaceHeight}
          onTimeIndexChange={onTimeIndexChange}
          onDepthChange={onDepthChange}
          frameReady={frameReady}
          onPlayingChange={onPlayingChange}
        />
      </section>

      {/* MODEL RUN TIME */}
      {modelRunTime && (
        <div style={{ marginTop: "auto", fontSize: 10, color: "rgba(255,255,255,0.3)", textAlign: "center" }}>
          Model run: {new Date(modelRunTime).toLocaleString(undefined, {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "UTC",
            timeZoneName: "short",
          })}
        </div>
      )}
      </aside>
    </>
  );
}