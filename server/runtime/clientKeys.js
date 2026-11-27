/**
 * Sentinels a standalone build (GEV_RUNTIME_CLIENT_KEYS=1) leaves in place of
 * the browser-side keys; server/runtime/serve.mjs replaces them with the live
 * values when it serves the script.
 */
export const RUNTIME_CLIENT_KEYS = Object.freeze({
  GOOGLE_MAPS_API_KEY: '__GEV_RUNTIME_GOOGLE_MAPS_API_KEY__',
  CESIUM_ION_TOKEN: '__GEV_RUNTIME_CESIUM_ION_TOKEN__',
});
