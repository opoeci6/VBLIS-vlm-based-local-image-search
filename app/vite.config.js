import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron/simple'
import fs from 'node:fs'

// The runtime manifest (which Python packs exist, with their SHA-256) is embedded in the main-process
// bundle at build time: electron/runtime/manifest.js reads __VBLIS_RUNTIME_MANIFEST__. Set
// VBLIS_RUNTIME_MANIFEST to a manifest.json (tools/runtime/make_manifest.py). Without it the value is
// null, and a packaged build then shows the "no_manifest" error; dev doesn't need one.
function runtimeManifestDefine() {
  const file = process.env.VBLIS_RUNTIME_MANIFEST
  if (!file) return 'null'
  // parsed and written again, so a broken file fails the build instead of the app
  return JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')))
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    electron({
      main: {
        entry: 'electron/main.js',
        vite: {
          define: { __VBLIS_RUNTIME_MANIFEST__: runtimeManifestDefine() },
        },
      },
      preload: {
        input: 'electron/preload.mjs',
      },
      renderer: {}
    })
  ],
})
