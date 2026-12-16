import type { Metadata } from "next";
import OceanViewer from "../components/OceanViewer";

export const metadata: Metadata = {
  title: "Cook Islands Ocean Circulation Forecast (CROCO)",
  description: "Ocean forecast for Cook Islands – temperature, salinity, currents",
};

// Rarotonga, Cook Islands
const COK_INITIAL_VIEW = {
  longitude: -159.7777,
  latitude: -21.2367,
  zoom: 7,
  pitch: 0,
  bearing: 0,
};

export default function CokCurrentPage() {
  return (
    <OceanViewer
      title="Cook Islands Ocean Circulation Forecast"
      datasetName="cok_d1_temp_salt_uv_z_all.zarr"
      initialView={COK_INITIAL_VIEW}
    />
  );
}
