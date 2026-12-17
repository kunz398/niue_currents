import type { Metadata } from "next";
import OceanViewer from "../components/OceanViewer";

export const metadata: Metadata = {
  title: "Cook Islands Ocean Circulation Forecast (CROCO)",
  description: "Ocean forecast for Cook Islands – temperature, salinity, currents",
};

// Whole country, Penrhyn in the north to Mangaia in the south
const COK_INITIAL_VIEW = {
  longitude: -161.7,
  latitude: -15.6,
  zoom: 4.6,
  pitch: 0,
  bearing: 0,
};

export default function CokCurrentPage() {
  return (
    <OceanViewer
      title="Cook Islands Ocean Circulation Forecast"
      datasetName="coks_d1_temp_salt_uv_z_all.zarr"
      initialView={COK_INITIAL_VIEW}
    />
  );
}
