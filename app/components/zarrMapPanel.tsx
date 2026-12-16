"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import Map, { type MapRef } from "react-map-gl/maplibre";
import { DeckGL } from "@deck.gl/react";
import { BitmapLayer, ScatterplotLayer } from "@deck.gl/layers";
import { COORDINATE_SYSTEM, type MapViewState } from "@deck.gl/core";
import { getFrameKey } from "../lib/frameKey";
import { LAYER_VARIABLES, loadLayerFrame } from "../lib/layerFrames";
import type { DepthLevel, GoToRequest, LayerState, ProbePoint } from "./OceanViewer";
import {
  CROCO_DATASET,
  loadDepthLevels,
  loadTimeSteps,
  loadLatLon,
  loadModelInitTime,
  findNearestIndex,
  findNearestLonIndex,
  hasArray,
  loadRasterSlice,
} from "../lib/zarrLoader";
import { getColormap, getColormapLUT, type ColormapName } from "../lib/colormaps";
import { ZARR_BASE_URL } from "../lib/layers.config";
import { WindAnimationOverlay } from "../lib/WindAnimationOverlay";

// Niue centre
const DEFAULT_INITIAL_VIEW: MapViewState = {
  longitude: -169.0,
  latitude: -19.05,
  zoom: 7,
  pitch: 0,
  bearing: 0,
};

// Which Zarr variable + colour range/scheme backs each LayerState toggle.
// temperature/velocity ranges match layers.config.ts's croco-temperature /
// croco-sea-velocity entries; salinity/zeta carry over the old WMS COLORSCALERANGE.
//
// Colormap choice follows what each field actually represents: temperature and
// sea surface height are diverging (cold/below-mean vs. hot/above-mean), so they
// use red-blue; salinity and velocity magnitude have no natural midpoint, so they
// use the sequential violet-to-yellow "viridis" ramp.
const RASTER_VARIABLES: Record<
  keyof LayerState,
  { min: number; max: number; label: string; colormap: ColormapName }
> = {
  temperature: { min: 20, max: 30, label: "Temperature (°C)", colormap: "red-blue" },
  salinity: { min: 34, max: 36, label: "Salinity (PSU)", colormap: "viridis" },
  velocity: { min: 0, max: 0.8, label: "Velocity (m/s)", colormap: "viridis" },
  // zeta is "free-surface elevation above geoid", not a zero-centered
  // anomaly — both Niue and Tuvalu's actual data clusters around 0.45-0.87m
  // (verified against the live datasets), so the domain is set to that band
  // rather than 0-0.8 to avoid washing out almost the whole map in one color.
  seaSurfaceHeight: { min: 0.4, max: 0.9, label: "Sea Surface Height (m)", colormap: "red-blue" },
};
const RASTER_KEYS = Object.keys(RASTER_VARIABLES) as (keyof LayerState)[];

// Temperature and velocity get their colour range from the actual loaded
// slice instead of the fixed defaults above — both vary a lot by depth/time
// (e.g. -1000m temperature is nowhere near the 20-30°C surface range), so a
// fixed scale either clips most of the data to one end or leaves it washed
// out. Salinity/zeta stay on fixed ranges since they cluster tightly enough
// that a fixed scale is more useful for comparing across frames.
const DYNAMIC_RANGE_KEYS = new Set<keyof LayerState>(["temperature", "velocity"]);

function buildLegendGradient(colormapName: ColormapName): string {
  const colormap = getColormap(colormapName);
  const stops = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const [r, g, b] = colormap(t);
    return `rgb(${r},${g},${b}) ${t * 100}%`;
  });
  return `linear-gradient(to right, ${stops.join(", ")})`;
}

// Basemap styles — defined at module scope so they're never recreated
const SATELLITE_STYLE = {
  version: 8 as const,
  sources: {
    satellite: {
      type: "raster" as const,
      tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
      tileSize: 256,
      // attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics",
    },
    // Esri's imagery tiles carry no place names on their own — this is Esri's
    // companion "reference" layer (transparent PNGs with place/road labels and
    // boundaries) meant to be stacked on top of World_Imagery for exactly that.
    satelliteLabels: {
      type: "raster" as const,
      tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"],
      tileSize: 256,
    },
  },
  layers: [
    { id: "satellite", type: "raster" as const, source: "satellite" },
    { id: "satellite-labels", type: "raster" as const, source: "satelliteLabels" },
  ],
};

const TOPO_STYLE = {
  version: 8 as const,
  sources: {
    topo: {
      type: "raster" as const,
      tiles: ["https://tile.opentopomap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      // attribution: "Map data: &copy; OpenStreetMap contributors, SRTM | Map style: &copy; OpenTopoMap (CC-BY-SA)",
    },
  },
  layers: [{ id: "topo", type: "raster" as const, source: "topo" }],
};

const BASEMAPS: { key: "dark" | "osm" | "carto" | "satellite" | "topo"; label: string; style: string | object }[] = [
  { key: "topo",      label: "Topo",          style: TOPO_STYLE },
  { key: "dark",      label: "Dark",          style: "https://tiles.openfreemap.org/styles/dark" },
  { key: "osm",       label: "OpenStreetMap", style: "https://tiles.openfreemap.org/styles/liberty" },
  { key: "carto",     label: "CartoDB",       style: "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json" },
  { key: "satellite", label: "Satellite",     style: SATELLITE_STYLE },
];

interface Coords {
  depths: number[];
  times: string[];
  timesMs: number[];
  lat: number[];
  lon: number[];
}

interface RasterImage {
  canvas: HTMLCanvasElement;
  bounds: [number, number, number, number];
}

interface DynamicRangeState {
  key: keyof LayerState;
  min: number;
  max: number;
}


interface Props {
  layers: LayerState;
  depth: DepthLevel;
  currentTime: string | null;
  probePoint: ProbePoint | null;
  onProbePointChange: (p: ProbePoint | null) => void;
  onHoverPointChange?: (p: ProbePoint | null) => void;
  goToRequest?: GoToRequest | null;
  particlesEnabled: boolean;
  particleSpeed: number;
  onModelRunTimeChange?: (iso: string | null) => void;
  onTimesChange?: (times: string[]) => void;
  onVelocityParticlesAvailabilityChange?: (datasetName: string, available: boolean) => void;
  // While playing, upcoming frames are preloaded.
  isPlaying?: boolean;
  // Reports the frame now on screen (or that failed to load), so playback can
  // wait for it before advancing.
  onFrameSettled?: (frameKey: string) => void;
  datasetName?: string;
  initialView?: MapViewState;
}

// Base displacement multiplier for the velocity flow particles before the
// user's speed control (particleSpeed) is applied.
const BASE_PARTICLE_SPEED_FACTOR = 0.35;

// How many time steps to fetch ahead of the one on screen during playback.
const PRELOAD_STEPS = 2;

export default function ZarrMapPanel({
  layers,
  depth,
  currentTime,
  probePoint,
  onProbePointChange,
  onHoverPointChange,
  goToRequest,
  particlesEnabled,
  particleSpeed,
  onModelRunTimeChange,
  onTimesChange,
  onVelocityParticlesAvailabilityChange,
  isPlaying = false,
  onFrameSettled,
  datasetName = CROCO_DATASET,
  initialView = DEFAULT_INITIAL_VIEW,
}: Props) {
  const [viewState, setViewState] = useState<MapViewState>(initialView);
  const [is3D, setIs3D] = useState(false);
  const [basemap, setBasemap] = useState<"dark" | "osm" | "carto" | "satellite" | "topo">("topo");
  const [showBasemapPicker, setShowBasemapPicker] = useState(false);
  const [coords, setCoords] = useState<Coords | null>(null);
  const [raster, setRaster] = useState<RasterImage | null>(null);
  const [dynamicRange, setDynamicRange] = useState<DynamicRangeState | null>(null);
  // What failed to load, if anything; "missing" means the dataset has no such
  // layer, so retrying is pointless. Bumping loadAttempt retries.
  const [loadError, setLoadError] = useState<"coords" | "layer" | "missing" | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mapRef = useRef<MapRef>(null);
  const [mapReady, setMapReady] = useState(false);
  const [velocityComponentsSupport, setVelocityComponentsSupport] = useState<{
    datasetName: string;
    enabled: boolean;
  } | null>(null);
  const windOverlayRef = useRef<WindAnimationOverlay | null>(null);
  const particleMountRef = useRef<HTMLDivElement>(null);
  // Raw values behind the current raster canvas, kept alongside it so a click
  // can look up the value under the cursor without a separate network round-trip.
  const rasterGridRef = useRef<{ data: Float32Array; width: number; height: number } | null>(null);
  // lon/lat is where the user clicked (anchors the popup); cellLon/cellLat is
  // the centre of the model cell the value actually comes from.
  const [valuePopup, setValuePopup] = useState<{
    lon: number;
    lat: number;
    cellLon: number;
    cellLat: number;
    value: number | null;
  } | null>(null);

  const activeKey = RASTER_KEYS.find((k) => layers[k]) ?? null;

  // Load coordinate arrays once per dataset.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      loadDepthLevels(datasetName),
      loadTimeSteps(datasetName),
      loadLatLon(datasetName),
    ])
      .then(([depths, times, { lat, lon }]) => {
        if (cancelled) return;
        setCoords({
          depths,
          times,
          timesMs: times.map((t) => new Date(t).getTime()),
          lat,
          lon,
        });
        setLoadError(null);
        onTimesChange?.(times);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError("coords");
        console.error("Failed to load Zarr coordinates:", err);
      });
    loadModelInitTime(datasetName)
      .then((iso) => {
        if (!cancelled) onModelRunTimeChange?.(iso);
      })
      .catch((err) => console.error("Failed to load model run time:", err));
    return () => {
      cancelled = true;
    };
    // A retry only needs to redo this if it's what failed (coords stay null).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasetName, onModelRunTimeChange, onTimesChange, coords ? 0 : loadAttempt]);

  // Some datasets (currently Tuvalu) carry current_speed but no u/v arrays.
  // Probe once per dataset so velocity raster still works while particle
  // animation is skipped cleanly when components are unavailable.
  useEffect(() => {
    let cancelled = false;

    Promise.all([hasArray(datasetName, "u"), hasArray(datasetName, "v")])
      .then(([hasU, hasV]) => {
        if (!cancelled) {
          const enabled = hasU && hasV;
          setVelocityComponentsSupport({ datasetName, enabled });
          onVelocityParticlesAvailabilityChange?.(datasetName, enabled);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setVelocityComponentsSupport({ datasetName, enabled: false });
          onVelocityParticlesAvailabilityChange?.(datasetName, false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [datasetName, onVelocityParticlesAvailabilityChange]);

  const canAnimateVelocity =
    velocityComponentsSupport?.datasetName === datasetName &&
    velocityComponentsSupport.enabled;

  // Read by the raster effect without re-running it: toggling particles or
  // playback must not by itself reload the current frame.
  const particlesEnabledRef = useRef(particlesEnabled);
  useEffect(() => {
    particlesEnabledRef.current = particlesEnabled;
  }, [particlesEnabled]);

  // Live only while playing; aborted on pause or when the layer/depth changes.
  const preloadSignalRef = useRef<AbortSignal | null>(null);
  useEffect(() => {
    if (!isPlaying) return;
    const controller = new AbortController();
    preloadSignalRef.current = controller.signal;
    return () => {
      controller.abort();
      preloadSignalRef.current = null;
    };
  }, [isPlaying, activeKey, depth, datasetName]);

  // Rebuild the colour raster whenever the active layer, depth, or time changes.
  useEffect(() => {
    if (!coords || !activeKey || !currentTime) {
      setRaster(null);
      setDynamicRange(null);
      rasterGridRef.current = null;
      setValuePopup(null);
      // Nothing to draw, so playback has nothing to wait for.
      if (coords && currentTime) onFrameSettled?.(getFrameKey(currentTime, depth, activeKey));
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const frameKey = getFrameKey(currentTime, depth, activeKey);
    const { min: configMin, max: configMax, colormap: colormapName } = RASTER_VARIABLES[activeKey];
    const isDynamic = DYNAMIC_RANGE_KEYS.has(activeKey);
    const timeIndex = findNearestIndex(coords.timesMs, new Date(currentTime).getTime());
    const depthIndex = findNearestIndex(coords.depths, depth);

    // Prevent stale legend bounds from the previous slice while a new dynamic
    // range is loading (or if the new request later fails).
    if (isDynamic) {
      setDynamicRange(null);
    }

    const loadFrame = (frameTimeIndex: number, signal: AbortSignal) => {
      const selector = { timeIndex: frameTimeIndex, depthIndex, signal };
      return loadLayerFrame(datasetName, activeKey, selector, particlesEnabledRef.current);
    };

    // One at a time and nearest first, so preloading never competes with the
    // frame needed next.
    const preloadNextFrames = async () => {
      const signal = preloadSignalRef.current;
      if (!signal) return;
      const last = Math.min(timeIndex + PRELOAD_STEPS, coords.times.length - 1);
      try {
        for (let i = timeIndex + 1; i <= last; i++) await loadFrame(i, signal);
      } catch {
        // Cancelled or failed — the frame loads normally when it's reached.
      }
    };

    loadFrame(timeIndex, controller.signal)
      .then(({ data, height, width }) => {
        if (cancelled) return;
        rasterGridRef.current = { data, width, height };
        // The value a previous click reported is for the old depth/time/layer
        // slice — drop it rather than let it silently go stale on screen.
        setValuePopup(null);

        let min = configMin;
        let max = configMax;
        if (isDynamic) {
          let dataMin = Infinity;
          let dataMax = -Infinity;
          let finiteCount = 0;
          for (let i = 0; i < data.length; i++) {
            const value = data[i];
            // Land cells come back as a literal 0 sentinel instead of NaN (see
            // note below) — exclude them here too, or a coastline's worth of
            // zeros would drag the computed min down and skew the whole scale.
            if (Number.isFinite(value) && value !== 0) {
              finiteCount++;
              if (value < dataMin) dataMin = value;
              if (value > dataMax) dataMax = value;
            }
          }
          if (dataMin <= dataMax && finiteCount > 0) {
            // A handful of cells can carry sentinel/fill values far outside the
            // real data range (e.g. land cells that should have been masked to
            // NaN but read back as exactly 0) — a literal min/max would let one
            // such cell wreck the whole colour scale. Bucket into a coarse
            // histogram and clip to the 1st/99th percentile instead — the same
            // robust-max approach already used for particle speed normalization
            // in WindAnimationOverlay, just without needing a full sort of
            // ~1.3M values every time the slice changes.
            const BIN_COUNT = 512;
            const span = dataMax - dataMin || 1;
            const bins = new Uint32Array(BIN_COUNT);
            for (let i = 0; i < data.length; i++) {
              const value = data[i];
              if (!Number.isFinite(value) || value === 0) continue;
              const binIdx = Math.min(BIN_COUNT - 1, Math.floor(((value - dataMin) / span) * BIN_COUNT));
              bins[binIdx]++;
            }
            const lowTarget = finiteCount * 0.01;
            const highTarget = finiteCount * 0.99;
            let cumulative = 0;
            let lowBin = 0;
            let highBin = BIN_COUNT - 1;
            for (let b = 0; b < BIN_COUNT; b++) {
              cumulative += bins[b];
              if (cumulative >= lowTarget) { lowBin = b; break; }
            }
            cumulative = 0;
            for (let b = 0; b < BIN_COUNT; b++) {
              cumulative += bins[b];
              if (cumulative >= highTarget) { highBin = b; break; }
            }
            min = dataMin + (lowBin / BIN_COUNT) * span;
            max = dataMin + ((highBin + 1) / BIN_COUNT) * span;
          }
          setDynamicRange({ key: activeKey, min, max });
        } else {
          setDynamicRange(null);
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const imageData = ctx.createImageData(width, height);
        // Precomputed 256-entry RGB table — looking up a pixel's color is now a
        // couple of array reads instead of re-running the colormap's branchy
        // math per pixel, which matters once playback is redrawing the raster
        // every ~400ms.
        const lut = getColormapLUT(colormapName);
        const lutMaxIndex = lut.length / 3 - 1;
        const range = max - min || 1;

        // The grid rows are evenly spaced in *latitude*, but deck.gl's
        // BitmapLayer by default paints the texture evenly in *Web-Mercator Y*,
        // which slides the land mask several cells off the coastline. The layer
        // is drawn with `_imageCoordinateSystem: "lnglat"` (see rasterLayer
        // below) so the GPU reprojects every pixel exactly — the canvas here is
        // just the model grid, one pixel per cell, flipped so row 0 is north.
        // (Resampling rows to a Mercator step on the CPU instead snapped every
        // cell edge to the nearest output row, misplacing it by up to half a
        // cell — enough to paint a land cell with its neighbour's colour.)
        const latN = coords.lat.length;
        const lonN = coords.lon.length;
        const latStep = (coords.lat[latN - 1] - coords.lat[0]) / (latN - 1); // signed
        const lonStep = (coords.lon[lonN - 1] - coords.lon[0]) / (lonN - 1); // signed
        const latAscending = latStep > 0;
        const lonAscending = lonStep > 0;

        // BitmapLayer bounds are the outer *edges* of the image, but lat/lon
        // hold cell *centres*; extend by half a cell so the raster isn't shifted
        // inward by half a grid cell.
        const latEdgeMin = Math.min(coords.lat[0], coords.lat[latN - 1]) - Math.abs(latStep) / 2;
        const latEdgeMax = Math.max(coords.lat[0], coords.lat[latN - 1]) + Math.abs(latStep) / 2;
        const lonEdgeMin = Math.min(coords.lon[0], coords.lon[lonN - 1]) - Math.abs(lonStep) / 2;
        const lonEdgeMax = Math.max(coords.lon[0], coords.lon[lonN - 1]) + Math.abs(lonStep) / 2;

        for (let row = 0; row < height; row++) {
          // Output row 0 = north edge of the image.
          const srcRow = latAscending ? height - 1 - row : row;
          const rowOff = row * width * 4;
          const srcRowOff = srcRow * width;
          for (let col = 0; col < width; col++) {
            const srcCol = lonAscending ? col : width - 1 - col;
            const value = data[srcRowOff + srcCol];
            const pixelIndex = rowOff + col * 4;

            // Land cells are supposed to be NaN (per the Zarr array's declared
            // fill_value) but the served data actually writes a literal 0 for
            // them instead — without this, they pass the finite check and get
            // painted at the bottom of the colour scale (e.g. solid blue for
            // the red-blue colormap), covering the island in flat color.
            if (!Number.isFinite(value) || value === 0) {
              imageData.data[pixelIndex + 3] = 0;
              continue;
            }

            const t = Math.min(1, Math.max(0, (value - min) / range));
            const lutOffset = ((t * lutMaxIndex + 0.5) | 0) * 3;
            imageData.data[pixelIndex] = lut[lutOffset];
            imageData.data[pixelIndex + 1] = lut[lutOffset + 1];
            imageData.data[pixelIndex + 2] = lut[lutOffset + 2];
            imageData.data[pixelIndex + 3] = Math.round(0.85 * 255);
          }
        }

        ctx.putImageData(imageData, 0, 0);
        setRaster({
          canvas,
          bounds: [lonEdgeMin, latEdgeMin, lonEdgeMax, latEdgeMax],
        });
        setLoadError(null);
        onFrameSettled?.(frameKey);
        void preloadNextFrames();
      })
      .catch((err) => {
        if (cancelled) return;
        if (isDynamic) {
          setDynamicRange(null);
        }
        // Clear the old frame rather than leave it showing under this label.
        setRaster(null);
        rasterGridRef.current = null;
        setValuePopup(null);
        setLoadError("layer");
        hasArray(datasetName, LAYER_VARIABLES[activeKey]).then((available) => {
          if (!cancelled && !available) setLoadError("missing");
        });
        // Don't let one bad frame stall playback forever.
        onFrameSettled?.(frameKey);
        console.error("Failed to load raster slice:", err);
      });

    return () => {
      cancelled = true;
      controller.abort();
      setLoadError(null);
    };
  }, [coords, activeKey, depth, currentTime, datasetName, onFrameSettled, loadAttempt]);

  // Same frame the raster shows, for the particle overlay.
  const frame = useMemo(
    () =>
      coords && currentTime
        ? {
            timeIndex: findNearestIndex(coords.timesMs, new Date(currentTime).getTime()),
            depthIndex: findNearestIndex(coords.depths, depth),
          }
        : null,
    [coords, currentTime, depth]
  );
  const frameKnown = frame !== null;

  // Drive a canvas-based flow-particle animation (u/v current vectors) on top
  // of the map while the velocity layer is active. This is a maplibre overlay
  // (not a deck.gl layer) so it can animate every frame without re-running
  // deck.gl's render pipeline.
  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (
      !map ||
      !mapReady ||
      !coords ||
      !frame ||
      activeKey !== "velocity" ||
      !particlesEnabled ||
      !canAnimateVelocity
    ) {
      windOverlayRef.current?.destroy();
      windOverlayRef.current = null;
      return;
    }

    const overlay = new WindAnimationOverlay(
      map,
      {
        datasetName,
        zarrBaseUrl: ZARR_BASE_URL,
        componentSource: {
          latValues: coords.lat,
          lonValues: coords.lon,
          load: async (timeIndex, depthIndex, signal) => {
            const selector = { timeIndex, depthIndex, signal };
            const [u, v] = await Promise.all([
              loadRasterSlice(datasetName, "u", selector),
              loadRasterSlice(datasetName, "v", selector),
            ]);
            return { u: u.data, v: v.data };
          },
        },
        initialTimeIndex: frame.timeIndex,
        initialDepthIndex: frame.depthIndex,
        speedFactor: BASE_PARTICLE_SPEED_FACTOR * particleSpeed,
        particleCount: 2000,
        particleSize: 2.6,
        minSpeed: 0,
        maxSpeed: 0.8,
      },
      particleMountRef.current ?? undefined,
    );
    windOverlayRef.current = overlay;

    return () => {
      overlay.destroy();
      windOverlayRef.current = null;
    };
    // particleSpeed is intentionally excluded: live speed changes are pushed
    // via setSpeedFactor() below instead of tearing down/reseeding particles.
    // `frame` likewise goes through setFrame(); only its availability matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, activeKey, particlesEnabled, datasetName, canAnimateVelocity, coords, frameKnown, loadAttempt]);

  // Adjust particle speed live without recreating the overlay (avoids a reseed/flicker).
  useEffect(() => {
    windOverlayRef.current?.setSpeedFactor(BASE_PARTICLE_SPEED_FACTOR * particleSpeed);
  }, [particleSpeed]);

  // Keep the particle field's time/depth in sync with the rest of the panel.
  useEffect(() => {
    if (frame) windOverlayRef.current?.setFrame(frame.timeIndex, frame.depthIndex);
  }, [frame]);

  const rasterLayer = useMemo(() => {
    if (!raster) return null;
    const [lonMin, latMin, lonMax, latMax] = raster.bounds;
    // deck.gl draws `bounds` as a single quad in continuous Mercator space —
    // it never wraps at ±180° the way MapLibre's own tiles do. For a dataset
    // that straddles the antimeridian (e.g. Tuvalu), once the camera pans/
    // zooms enough that its longitude is represented on the "other side" of
    // 180° from our fixed bounds, the quad ends up ~360° away from the
    // viewport — i.e. it vanishes. Re-anchor it to whichever 360°-shifted
    // copy is nearest the camera on every render (cheap arithmetic, no
    // re-decoding) so it stays visible regardless of how the camera wrapped.
    const lonCenter = (lonMin + lonMax) / 2;
    const offset = Math.round((viewState.longitude - lonCenter) / 360) * 360;
    return new BitmapLayer({
      id: "zarr-raster",
      image: raster.canvas,
      bounds: [lonMin + offset, latMin, lonMax + offset, latMax],
      // The canvas is an equirectangular lat/lon grid — have the shader map
      // each screen pixel back to lon/lat so cells land exactly where they are.
      _imageCoordinateSystem: COORDINATE_SYSTEM.LNGLAT,
      opacity: 0.85,
      parameters: { depthTest: false },
      // Nearest-neighbour sampling: prevents WebGL from blurring the texture
      // when the camera zooms in and each model cell covers many screen pixels.
      textureParameters: {
        minFilter: "nearest",
        magFilter: "nearest",
        mipmapFilter: "none",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
      },
    });
  }, [raster, viewState.longitude]);

  const markerLayer = useMemo(
    () =>
      probePoint
        ? new ScatterplotLayer({
            id: "probe-marker",
            data: [probePoint],
            // Same antimeridian re-anchoring as the raster: keep the marker's
            // single point glued to whichever 360°-shifted copy is nearest
            // the camera, instead of leaving it pinned to the wrap it was
            // clicked in.
            getPosition: (d: ProbePoint) => [
              d.lon + Math.round((viewState.longitude - d.lon) / 360) * 360,
              d.lat,
            ],
            getRadius: 8,
            radiusUnits: "pixels" as const,
            getFillColor: [255, 255, 255, 220],
            getLineColor: [59, 130, 246, 255],
            stroked: true,
            lineWidthMinPixels: 2,
            pickable: false,
          })
        : null,
    [probePoint, viewState.longitude]
  );

  // Shared by clicking the map and by submitting a typed lon/lat in the
  // bottom bar — both should drop the probe marker and open the same value
  // popup at that point.
  const applyProbe = useCallback(
    (lon: number, lat: number) => {
      onProbePointChange({ lon, lat });

      const grid = rasterGridRef.current;
      if (!coords || !grid) {
        setValuePopup(null);
        return;
      }

      const latIdx = findNearestIndex(coords.lat, lat);
      const lonIdx = findNearestLonIndex(coords.lon, lon);
      const raw = grid.data[latIdx * grid.width + lonIdx];
      // Land cells carry a 0 sentinel instead of NaN (same quirk the raster
      // colouring works around) — surface those as "no data" rather than 0.
      const value = Number.isFinite(raw) && raw !== 0 ? raw : null;
      setValuePopup({ lon, lat, cellLon: coords.lon[lonIdx], cellLat: coords.lat[latIdx], value });
    },
    [onProbePointChange, coords]
  );

  const handleMapClick = useCallback(
    (info: { coordinate?: number[] | null }) => {
      if (!info.coordinate) return;
      const [lon, lat] = info.coordinate;
      applyProbe(lon, lat);
    },
    [applyProbe]
  );

  // Triggered by the "go to coordinates" form in the bottom bar: pan the
  // camera there and open the same popup a click would, without disturbing
  // the current zoom/pitch/bearing.
  useEffect(() => {
    if (!goToRequest) return;
    const { lon, lat } = goToRequest;
    setViewState((vs) => ({ ...vs, longitude: lon, latitude: lat }));
    applyProbe(lon, lat);
    // Only re-run when a new request comes in (nonce changes) — applyProbe
    // itself changes identity as coords/probe state update, and re-running
    // this effect then would silently re-jump the camera to a stale request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goToRequest]);

  // deck.gl still fires onHover on pointerleave (with x/y forced to -1) rather
  // than omitting the callback, and getEmptyPickingInfo unprojects that (-1,-1)
  // pixel into a bogus-but-defined coordinate. Ignore that case entirely so the
  // readout keeps showing the last real position instead of blanking out when
  // the cursor leaves the map.
  const handleMapHover = useCallback(
    (info: { coordinate?: number[] | null; x: number; y: number }) => {
      if (!info.coordinate || info.x < 0 || info.y < 0) return;
      const [lon, lat] = info.coordinate;
      onHoverPointChange?.({ lon, lat });
    },
    [onHoverPointChange]
  );

  const handleZoomIn = useCallback(
    () => setViewState((vs) => ({ ...vs, zoom: Math.min(vs.zoom + 1, 18) })),
    []
  );
  const handleZoomOut = useCallback(
    () => setViewState((vs) => ({ ...vs, zoom: Math.max(vs.zoom - 1, 1) })),
    []
  );
  const handleToggle3D = useCallback(() => {
    setIs3D((prev) => {
      const next = !prev;
      setViewState((vs) => ({ ...vs, pitch: next ? 45 : 0 }));
      return next;
    });
  }, []);

  // Screen position for the value popup, re-projected whenever the point or
  // camera changes so it tracks the point during pan/zoom. Rendered as a plain
  // sibling div (like the particle canvas) rather than react-map-gl's Popup:
  // that Popup mounts inside <Map>, which maplibre stacks at z-index:-1 behind
  // deck.gl's own (transparent but pointer-events:auto) canvas — so its close
  // button visually sits on top but every click actually still lands on the
  // canvas underneath, hijacking the close click into an immediate new map
  // click. A plain sibling div is outside that stacking trap entirely.
  const [popupScreenPos, setPopupScreenPos] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!valuePopup) {
      setPopupScreenPos(null);
      return;
    }
    const map = mapRef.current?.getMap();
    setPopupScreenPos(map ? map.project([valuePopup.lon, valuePopup.lat]) : null);
  }, [valuePopup, viewState]);

  const activeLegend = activeKey ? RASTER_VARIABLES[activeKey] : null;
  const legendGradient = useMemo(
    () => (activeLegend ? buildLegendGradient(activeLegend.colormap) : null),
    [activeLegend]
  );
  const activeDynamicRange =
    activeKey && dynamicRange?.key === activeKey ? dynamicRange : null;
  const legendMin = activeDynamicRange?.min ?? activeLegend?.min;
  const legendMax = activeDynamicRange?.max ?? activeLegend?.max;
  const formatLegendValue = (value: number) =>
    Number.isInteger(value) ? String(value) : value.toFixed(2);

  return (
    <div className="relative w-full h-full">
      <DeckGL
        viewState={viewState}
        controller={true}
        layers={[...(rasterLayer ? [rasterLayer] : []), ...(markerLayer ? [markerLayer] : [])]}
        onViewStateChange={({ viewState: vs }) =>
          setViewState(vs as MapViewState)
        }
        onClick={handleMapClick}
        onHover={handleMapHover}
        style={{ position: "absolute", inset: "0" }}
      >
        <Map
          ref={mapRef}
          onLoad={() => setMapReady(true)}
          mapStyle={BASEMAPS.find((b) => b.key === basemap)!.style as string}
          style={{ width: "100%", height: "100%" }}
          attributionControl={{ compact: true }}
        />
      </DeckGL>

      {valuePopup && activeLegend && popupScreenPos && (
        <div
          // The flow-particle canvas (mounted below) is forced to z-index:10000
          // to clear deck.gl's own canvas, which lives outside this stacking
          // context — every other overlay here has to clear that same bar.
          className="absolute z-[10010] -translate-x-1/2 pointer-events-none"
          style={{ left: popupScreenPos.x, top: popupScreenPos.y - 14 }}
        >
          <div className="-translate-y-full bg-[#1a1f2e] border border-[#2d3748] rounded-lg px-3 py-2 shadow-lg pointer-events-auto relative min-w-[7rem]">
            <button
              onClick={() => setValuePopup(null)}
              aria-label="Close popup"
              className="absolute top-1 right-1.5 text-slate-400 hover:text-slate-200 text-sm leading-none"
            >
              ×
            </button>
            <p className="text-[11px] font-semibold text-slate-200 mb-0.5 pr-3">{activeLegend.label}</p>
            <p className="text-[11px] text-slate-300">
              {valuePopup.value !== null ? valuePopup.value.toFixed(2) : "No data"}
            </p>
            <p className="text-[10px] text-slate-500 font-mono mt-0.5">
              {(() => {
                // Report the model cell centre (what the value belongs to),
                // normalised to ±180° so it reads as a normal E/W longitude.
                const cellLon = ((((valuePopup.cellLon + 180) % 360) + 360) % 360) - 180;
                return `cell ${Math.abs(valuePopup.cellLat).toFixed(4)}°${valuePopup.cellLat >= 0 ? "N" : "S"}, ${Math.abs(cellLon).toFixed(4)}°${cellLon >= 0 ? "E" : "W"}`;
              })()}
            </p>
          </div>
        </div>
      )}

      {/* Mount point for the flow-particle canvas. Rendered as a sibling after
          DeckGL (not inside the map container) so it stacks above deck.gl's own
          canvas via normal DOM-order painting — z-index alone can't do this
          since the two canvases don't share a stacking context. */}
      <div ref={particleMountRef} className="absolute inset-0 pointer-events-none" />

      {/* Legend colorbar — for the single active raster layer */}
      {loadError && (activeKey || loadError === "coords") && (
        <div
          role="alert"
          className="absolute top-3 left-1/2 -translate-x-1/2 z-[10010] flex items-center gap-3 bg-[#1a1f2e]/95 border border-[#2d3748] rounded-lg px-3 py-2 text-xs text-slate-200 shadow-lg"
        >
          <span>
            {loadError === "missing"
              ? "This layer isn't available for this location."
              : loadError === "coords"
              ? "Couldn't load the forecast data."
              : "Couldn't load this layer."}
          </span>
          {loadError !== "missing" && (
            <button
              type="button"
              onClick={() => {
                setLoadError(null);
                setLoadAttempt((n) => n + 1);
              }}
              className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-white transition-colors"
            >
              Try again
            </button>
          )}
        </div>
      )}

      {activeLegend && (
        <div className="absolute bottom-3 left-3 sm:bottom-4 sm:left-4 z-[10010] pointer-events-none select-none">
          <div className="bg-[#1a1f2e]/90 rounded-lg px-2.5 py-1.5 sm:px-3 sm:py-2 border border-[#2d3748]">
            <p className="text-[10px] sm:text-[11px] text-slate-300 mb-1 sm:mb-1.5 font-medium">{activeLegend.label}</p>
            <div className="h-2.5 sm:h-3 w-28 sm:w-44 rounded" style={{ background: legendGradient ?? undefined }} />
            <div className="flex justify-between mt-1">
              <span className="text-[9px] text-slate-400">{legendMin !== undefined ? formatLegendValue(legendMin) : ""}</span>
              <span className="text-[9px] text-slate-400">{legendMax !== undefined ? formatLegendValue(legendMax) : ""}</span>
            </div>
          </div>
        </div>
      )}

      {/* Basemap switcher — top right */}
      <div className="absolute top-3 right-3 z-[10010]">
        <button
          onClick={() => setShowBasemapPicker((v) => !v)}
          className="flex items-center gap-1.5 px-2.5 py-1.5 sm:px-3 bg-[#1a1f2e]/90 border border-[#2d3748] rounded-lg text-[11px] text-slate-300 hover:bg-[#2d3748] transition-colors"
        >
          <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polygon points="3,6 9,3 15,6 21,3 21,18 15,21 9,18 3,21" />
            <line x1="9" y1="3" x2="9" y2="18" />
            <line x1="15" y1="6" x2="15" y2="21" />
          </svg>
          <span className="hidden sm:inline">{BASEMAPS.find((b) => b.key === basemap)!.label}</span>
        </button>
        {showBasemapPicker && (
          <div className="absolute right-0 mt-1 w-40 sm:w-44 bg-[#1a1f2e] border border-[#2d3748] rounded-lg overflow-hidden shadow-lg">
            {BASEMAPS.map((b) => (
              <button
                key={b.key}
                onClick={() => { setBasemap(b.key); setShowBasemapPicker(false); }}
                className={`w-full text-left px-3 py-2 text-[12px] transition-colors ${
                  basemap === b.key
                    ? "bg-blue-600/30 text-blue-300"
                    : "text-slate-300 hover:bg-[#2d3748]"
                }`}
              >
                {b.key === basemap && <span className="mr-1.5">✓</span>}{b.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Zoom + 3D controls */}
      <div className="absolute right-3 top-1/2 -translate-y-1/2 z-[10010] flex flex-col gap-1">
        <button
          onClick={handleZoomIn}
          className="w-9 h-9 bg-[#1a1f2e]/90 border border-[#2d3748] rounded text-slate-200 text-lg font-light flex items-center justify-center hover:bg-[#2d3748] transition-colors"
        >
          +
        </button>
        <button
          onClick={handleZoomOut}
          className="w-9 h-9 bg-[#1a1f2e]/90 border border-[#2d3748] rounded text-slate-200 text-lg font-light flex items-center justify-center hover:bg-[#2d3748] transition-colors"
        >
          −
        </button>
        <button
          onClick={handleToggle3D}
          className={`w-9 h-9 border rounded text-[11px] font-semibold flex items-center justify-center transition-colors ${
            is3D
              ? "bg-blue-600 border-blue-500 text-white"
              : "bg-[#1a1f2e]/90 border-[#2d3748] text-slate-300 hover:bg-[#2d3748]"
          }`}
        >
          3D
        </button>
      </div>
    </div>
  );
}
