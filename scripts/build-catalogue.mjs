// Build a catalogue release: node scripts/build-catalogue.mjs <serial> (after tsc -b; `pnpm catalogue <serial>`).
//
// 0. Refuses a serial below the one in the existing catalogue/index.json, before writing anything.
// 1. Writes catalogue/kinds/<capability>/1.schema.json from capabilityJsonSchema.
// 2. Builds the bundle from every catalogue/kinds/<kind>/<n>.schema.json and
//    catalogue/mappings/*.json (one mapping per file; the folder may be missing).
// 3. Writes it to catalogue/releases/<serial>.json, refusing to change an existing release.
// 4. Writes catalogue/index.json with the bundle's SHA-256.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITIES, CATALOGUE_FORMAT, CatalogueIndexSchema, capabilityJsonSchema, parseCatalogue, sha256Hex } from "../dist/index.js";

const fail = (message) => {
  console.error(`build-catalogue: ${message}`);
  process.exit(1);
};

const arg = process.argv[2] ?? "";
if (!/^[1-9][0-9]{0,5}$/.test(arg)) fail("usage: build-catalogue.mjs <serial> (1 to 999999)");
const serial = Number(arg);

const dir = join(import.meta.dirname, "..", "catalogue");
const toJson = (value) => JSON.stringify(value, null, 2) + "\n";
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// A serial never goes backwards: clients with no cache trust whatever index.json names.
if (existsSync(join(dir, "index.json"))) {
  const published = CatalogueIndexSchema.safeParse(readJson(join(dir, "index.json")));
  if (!published.success) fail("catalogue/index.json exists but is not a valid index");
  if (serial < published.data.serial) fail(`serial ${serial} is below the published serial ${published.data.serial}; a serial never goes backwards`);
}

for (const c of CAPABILITIES) {
  mkdirSync(join(dir, "kinds", c), { recursive: true });
  writeFileSync(join(dir, "kinds", c, "1.schema.json"), toJson(capabilityJsonSchema(c)));
}

const kinds = {};
for (const kind of readdirSync(join(dir, "kinds")).sort()) {
  const versions = {};
  const files = readdirSync(join(dir, "kinds", kind)).filter((f) => f.endsWith(".schema.json"));
  for (const f of files.sort((a, b) => parseInt(a, 10) - parseInt(b, 10)))
    versions[f.slice(0, -".schema.json".length)] = readJson(join(dir, "kinds", kind, f));
  kinds[kind] = { versions };
}

const mappingsDir = join(dir, "mappings");
const mappings = existsSync(mappingsDir)
  ? readdirSync(mappingsDir).filter((f) => f.endsWith(".json")).sort().map((f) => readJson(join(mappingsDir, f)))
  : [];

const bundle = { format: CATALOGUE_FORMAT, serial, kinds, mappings };
const parsed = parseCatalogue(bundle);
if (parsed === null) fail("the bundle is not a valid catalogue");
if (parsed.dropped > 0) fail(`${parsed.dropped} mapping(s) would be dropped by parseCatalogue`);

const text = toJson(bundle);
const bundlePath = `releases/${serial}.json`;
mkdirSync(join(dir, "releases"), { recursive: true });
if (existsSync(join(dir, bundlePath))) {
  if (readFileSync(join(dir, bundlePath), "utf8") !== text) fail(`${bundlePath} exists with different content; a release never changes`);
} else {
  writeFileSync(join(dir, bundlePath), text);
}

const index = CatalogueIndexSchema.parse({ format: CATALOGUE_FORMAT, serial, bundle: bundlePath, sha256: await sha256Hex(text) });
writeFileSync(join(dir, "index.json"), toJson(index));
console.log(`catalogue: ${bundlePath} ${index.sha256}`);
