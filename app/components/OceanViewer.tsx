"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { preconnect } from "react-dom";
import dynamic from "next/dynamic";
import type { MapViewState } from "@deck.gl/core";
import ControlBar from "./ControlBar";
import LayersPanel from "./LayersPanel";
import BottomPanel from "./BottomPanel";
import { getFrameKey } from "../lib/frameKey";
import { LAYER_VARIABLES, preloadInitialFrame, preloadLayer } from "../lib/layerFrames";
import { hasArray } from "../lib/zarrLoader";
import { ZARR_BASE_URL } from "../lib/layers.config";


// Dynamically import ZarrMapPanel to avoid SSR issues with maplibre-gl / deck.gl
const ZarrMapPanel = dynamic(() => import("./zarrMapPanel"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center text-sm text-slate-500">
      Loading map…
    </div>
  ),
});

export type DepthLevel =
  | -5
  | -10
  | -20
  | -30
  | -50
  | -100
  | -300
  | -500
  | -1000;

export interface LayerState {
  temperature: boolean;
  salinity: boolean;
  velocity: boolean;
  seaSurfaceHeight: boolean;
}

export interface ProbePoint {
  lon: number;
  lat: number;
}

// Bumping `nonce` (rather than just comparing lon/lat) lets the same
// coordinates be requested twice in a row and still trigger the map to
// re-pan / reopen the popup each time.
export interface GoToRequest extends ProbePoint {
  nonce: number;
}

export interface AppState {
  layers: LayerState;
  depth: DepthLevel;
  timeIndex: number;
  availableTimes: string[];
  probePoint: ProbePoint | null;
  hoverPoint: ProbePoint | null;
  particlesEnabled: boolean;
  particleSpeed: number;
  modelRunTime: string | null;
}

const INITIAL_STATE: AppState = {
  layers: {
    temperature: false,
    salinity: false,
    velocity: true,
    seaSurfaceHeight: false,
  },
  depth: -5,
  timeIndex: 0,
  availableTimes: [],
  probePoint: null,
  hoverPoint: null,
  particlesEnabled: true,
  particleSpeed: 1,
  modelRunTime: null,
};

const INITIAL_LAYER =
  (Object.keys(INITIAL_STATE.layers) as (keyof LayerState)[]).find((k) => INITIAL_STATE.layers[k]) ?? "velocity";

// Long enough that sweeping the pointer across the list doesn't fetch each layer.
const HOVER_PRELOAD_DELAY_MS = 120;

interface Props {
  title?: string;
  datasetName?: string;
  initialView?: MapViewState;
  disabledLayers?: (keyof LayerState)[];
}

export default function OceanViewer({ title, datasetName, initialView, disabledLayers }: Props) {
  const [state, setState] = useState<AppState>(INITIAL_STATE);
  const [velocityParticleSupport, setVelocityParticleSupport] = useState<{
    datasetName: string;
    available: boolean;
  } | null>(null);
  const [goToRequest, setGoToRequest] = useState<GoToRequest | null>(null);
  const goToNonceRef = useRef(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [settledFrame, setSettledFrame] = useState<string | null>(null);
  // Step the charts hold on during playback (see chartFrame below).
  const [heldChartFrame, setHeldChartFrame] = useState<{ time: string | null; depth: DepthLevel } | null>(null);
  // Layers panel becomes a slide-in drawer below the `md` breakpoint (see
  // LayersPanel) — closed by default so the map gets full width on phones.
  const [mobileLayersOpen, setMobileLayersOpen] = useState(false);
  // Chart strip becomes a collapsible bottom sheet below `md` — starts
  // closed so the map keeps most of the screen on phones.
  const [mobileChartsOpen, setMobileChartsOpen] = useState(false);

  // The timeline comes straight from the Zarr dataset's own `time` axis
  // (reported up by ZarrMapPanel once it loads coordinates) rather than a
  // separate metadata lookup — this used to hit a legacy THREDDS/WMS
  // endpoint that was hardcoded to Niue's feed and on a totally different
  // forecast cycle than the actual Zarr data, so the timeline never lined
  // up with what the map could actually render.
  const setAvailableTimes = useCallback((all: string[]) => {
    setState((s) => {
      if (all.length === 0) {
        return { ...s, availableTimes: [], timeIndex: 0 };
      }

      const previousTime = s.availableTimes[s.timeIndex];
      const preservedIndex = previousTime ? all.indexOf(previousTime) : -1;
      const nextIndex = preservedIndex >= 0 ? preservedIndex : Math.max(0, all.length - 1);

      return {
        ...s,
        availableTimes: all,
        timeIndex: nextIndex,
      };
    });
  }, []);

  const setLayerToggle = useCallback(
    (key: keyof LayerState, value: boolean) =>
      setState((s) => ({
        ...s,
        layers: value
          ? {
              temperature: false,
              salinity: false,
              velocity: false,
              seaSurfaceHeight: false,
              [key]: true,
            }
          : { ...s.layers, [key]: false },
      })),
    []
  );

  const setDepth = useCallback(
    (d: DepthLevel) => setState((s) => ({ ...s, depth: d })),
    []
  );

  const setTimeIndex = useCallback(
    (i: number) => setState((s) => ({ ...s, timeIndex: i })),
    []
  );

  const setProbePoint = useCallback(
    (p: ProbePoint | null) => setState((s) => ({ ...s, probePoint: p })),
    []
  );

  const setHoverPoint = useCallback(
    (p: ProbePoint | null) => setState((s) => ({ ...s, hoverPoint: p })),
    []
  );

  const goToLocation = useCallback((lon: number, lat: number) => {
    goToNonceRef.current += 1;
    setGoToRequest({ lon, lat, nonce: goToNonceRef.current });
  }, []);

  const setParticlesEnabled = useCallback(
    (enabled: boolean) => setState((s) => ({ ...s, particlesEnabled: enabled })),
    []
  );

  const setParticleSpeed = useCallback(
    (speed: number) => setState((s) => ({ ...s, particleSpeed: speed })),
    []
  );

  const setModelRunTime = useCallback(
    (iso: string | null) => setState((s) => ({ ...s, modelRunTime: iso })),
    []
  );

  const setVelocityParticlesAvailability = useCallback(
    (reportedDatasetName: string, available: boolean) => {
      setVelocityParticleSupport({ datasetName: reportedDatasetName, available });
      if (!available) {
        setState((s) => (s.particlesEnabled ? { ...s, particlesEnabled: false } : s));
      }
    },
    []
  );

  const currentTime =
    state.availableTimes[state.timeIndex] ?? null;
  const activeLayer =
    (Object.keys(state.layers) as (keyof LayerState)[]).find((k) => state.layers[k]) ?? null;
  const frameReady = settledFrame === getFrameKey(currentTime, state.depth, activeLayer);

  // The charts cost dozens of requests per time step and hundreds per depth
  // (playback advances depth when it wraps), so during playback they stay on
  // one step and catch up on pause. Clicking a point while playing moves them
  // to the step on screen at that moment.
  const currentFrame = { time: currentTime, depth: state.depth };
  const chartFrame = (isPlaying && heldChartFrame) || currentFrame;
  const handlePlayingChange = (playing: boolean) => {
    setHeldChartFrame(playing ? currentFrame : null);
    setIsPlaying(playing);
  };
  const handleProbePointChange = (p: ProbePoint | null) => {
    if (isPlaying) setHeldChartFrame(currentFrame);
    setProbePoint(p);
  };

  const activeDatasetName = datasetName ?? "d1_temp_salt_uv_z_all.zarr";

  // Open the data connection while the page's own scripts are still loading.
  if (/^https?:/.test(ZARR_BASE_URL)) {
    preconnect(new URL(ZARR_BASE_URL).origin, { crossOrigin: "anonymous" });
  }

  // Preloads only warm the cache: failures are reported by the real load.
  useEffect(() => {
    const controller = new AbortController();
    preloadInitialFrame(activeDatasetName, INITIAL_LAYER, controller.signal).catch(() => {});
    return () => controller.abort();
  }, [activeDatasetName]);

  // Not every location's dataset includes sea surface height (Niue's doesn't),
  // so its button only appears once the dataset is known to have it.
  const [seaSurfaceHeightDataset, setSeaSurfaceHeightDataset] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    hasArray(activeDatasetName, LAYER_VARIABLES.seaSurfaceHeight).then((available) => {
      if (!cancelled && available) setSeaSurfaceHeightDataset(activeDatasetName);
    });
    return () => {
      cancelled = true;
    };
  }, [activeDatasetName]);
  const hiddenLayers: (keyof LayerState)[] =
    seaSurfaceHeightDataset === activeDatasetName ? [] : ["seaSurfaceHeight"];

  const hoverPreloadRef = useRef<AbortController | null>(null);
  const handleLayerHover = (layer: keyof LayerState | null) => {
    // If the layer was clicked, the map is now waiting on the same download, so
    // this abort only withdraws the preload's interest in it.
    hoverPreloadRef.current?.abort();
    hoverPreloadRef.current = null;
    if (!layer || layer === activeLayer || !currentTime || isPlaying) return;
    const controller = new AbortController();
    hoverPreloadRef.current = controller;
    setTimeout(() => {
      if (controller.signal.aborted) return;
      preloadLayer(activeDatasetName, layer, {
        time: currentTime,
        depth: state.depth,
        particlesEnabled: state.particlesEnabled,
        signal: controller.signal,
      }).catch(() => {});
    }, HOVER_PRELOAD_DELAY_MS);
  };
  const velocityParticlesAvailable =
    velocityParticleSupport?.datasetName === activeDatasetName
      ? velocityParticleSupport.available
      : null;

  return (
    <div className="flex flex-col h-full bg-[#0f1117] text-slate-200 select-none">
      {/* Top control bar */}
      <ControlBar title={title} onMenuClick={() => setMobileLayersOpen((v) => !v)} />

      {/* Main content area */}
      <div className="flex flex-1 min-h-0 relative overflow-hidden">
        {/* Left sidebar — fixed drawer on mobile, static column on desktop */}
        <LayersPanel
          layers={state.layers}
          depth={state.depth}
          timeIndex={state.timeIndex}
          availableTimes={state.availableTimes}
          currentTime={currentTime}
          particlesEnabled={state.particlesEnabled}
          particleSpeed={state.particleSpeed}
          velocityParticlesAvailable={velocityParticlesAvailable}
          modelRunTime={state.modelRunTime}
          disabledLayers={disabledLayers}
          hiddenLayers={hiddenLayers}
          isOpen={mobileLayersOpen}
          onClose={() => setMobileLayersOpen(false)}
          onLayerToggle={setLayerToggle}
          onLayerHover={handleLayerHover}
          onDepthChange={setDepth}
          onTimeIndexChange={setTimeIndex}
          frameReady={frameReady}
          onPlayingChange={handlePlayingChange}
          onParticlesEnabledChange={setParticlesEnabled}
          onParticleSpeedChange={setParticleSpeed}
        />

        {/* Map + charts column */}
        <div className="flex flex-col flex-1 min-w-0">
          {/* Map */}
          <div className="flex-1 relative min-h-0">
            <ZarrMapPanel
              layers={state.layers}
              depth={state.depth}
              currentTime={currentTime}
              probePoint={state.probePoint}
              onProbePointChange={handleProbePointChange}
              onHoverPointChange={setHoverPoint}
              goToRequest={goToRequest}
              particlesEnabled={state.particlesEnabled}
              particleSpeed={state.particleSpeed}
              onModelRunTimeChange={setModelRunTime}
              onTimesChange={setAvailableTimes}
              onVelocityParticlesAvailabilityChange={setVelocityParticlesAvailability}
              isPlaying={isPlaying}
              onFrameSettled={setSettledFrame}
              datasetName={datasetName}
              initialView={initialView}
            />
          </div>

          {/* Bottom chart panel — collapsible sheet on mobile, always-open strip on desktop */}
          {!state.layers.seaSurfaceHeight && (
            <BottomPanel
              layers={state.layers}
              probePoint={state.probePoint}
              hoverPoint={state.hoverPoint}
              depth={chartFrame.depth}
              currentTime={chartFrame.time}
              availableTimes={state.availableTimes}
              datasetName={datasetName}
              onGoToLocation={goToLocation}
              mobileOpen={mobileChartsOpen}
              onMobileOpenChange={setMobileChartsOpen}
            />
          )}
        </div>
      </div>
    </div>
  );
}
