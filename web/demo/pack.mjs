// The artifact host serves only common web file types. Re-encode the map's binary
// files (.pmtiles tiles, .pbf glyphs) as JSON strings of base64; src/demo/backend.ts
// decodes them when the map asks for the originals.
import { readdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
const walk = (d) => readdirSync(d).flatMap((f) => {
  const p = join(d, f)
  return statSync(p).isDirectory() ? walk(p) : [p]
})
for (const f of walk('dist-demo')) {
  if (!/\.(pmtiles|pbf)$/.test(f)) continue
  writeFileSync(f + '.json', JSON.stringify(readFileSync(f).toString('base64')))
  rmSync(f)
}
