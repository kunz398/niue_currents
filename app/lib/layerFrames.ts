import type { LayerState } from "../components/OceanViewer";
import {
  findNearestIndex,
  hasArray,
  loadCurrentSpeedSlice,
  loadDepthLevels,
  loadLatLon,
  loadRasterSlice,
  loadTimeCount,
  loadTimeSteps,
  type RasterSlice,
  type SliceSelector,
} from "./zarrLoader";

export type LayerKey = keyof LayerState;

/** Zarr variable behind each map layer. */
export const LAYER_VARIABLES: Record<LayerKey, string> = {
  temperature: "temperature",
  salinity: "salinity",
  velocity: "current_speed",
  seaSurfaceHeight: "zeta",
};

/** Load the grid a layer draws for one time step and depth. */
export function loadLayerFrame(
  datasetName: string,
  layer: LayerKey,
  selector: SliceSelector,
  particlesEnabled: boolean
): Promise<RasterSlice> {
  return layer === "velocity"
    ? loadCurrentSpeedSlice(datasetName, selector, particlesEnabled)
    : loadRasterSlice(datasetName, LAYER_VARIABLES[layer], selector);
}

/**
 * Warm the cache with everything the first frame needs. Called before the map
 * bundle has even downloaded, and fetches the frame alongside the coordinates
 * rather than after them. Assumes the viewer's defaults (last time step, first
 * depth level); if those ever change the only cost is a wasted fetch.
 */
export async function preloadInitialFrame(
  datasetName: string,
  layer: LayerKey,
  signal: AbortSignal
): Promise<void> {
  const count = await loadTimeCount(datasetName);
  if (signal.aborted || !count) return;
  await Promise.all([
    loadDepthLevels(datasetName),
    loadTimeSteps(datasetName),
    loadLatLon(datasetName),
    loadLayerFrame(datasetName, layer, { timeIndex: count - 1, depthIndex: 0, signal }, true),
  ]);
}

/** Warm the cache with a layer the user looks about to select. */
export async function preloadLayer(
  datasetName: string,
  layer: LayerKey,
  { time, depth, particlesEnabled, signal }: {
    time: string;
    depth: number;
    particlesEnabled: boolean;
    signal: AbortSignal;
  }
): Promise<void> {
  const [available, depths, times] = await Promise.all([
    hasArray(datasetName, LAYER_VARIABLES[layer]),
    loadDepthLevels(datasetName),
    loadTimeSteps(datasetName),
  ]);
  if (!available || signal.aborted) return;
  const timeIndex = times.indexOf(time);
  if (timeIndex < 0) return;
  await loadLayerFrame(
    datasetName,
    layer,
    { timeIndex, depthIndex: findNearestIndex(depths, depth), signal },
    particlesEnabled
  );
}
