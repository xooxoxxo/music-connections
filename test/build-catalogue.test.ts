import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The script imports ../dist/index.js, so it runs against the built package (`pnpm build`).
const root = join(import.meta.dirname, "..");
const built = existsSync(join(root, "dist", "index.js"));

/** A scratch copy of the script with the repository's catalogue and a link to dist. */
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-build-catalogue-"));
  mkdirSync(join(dir, "scripts"));
  cpSync(join(root, "scripts", "build-catalogue.mjs"), join(dir, "scripts", "build-catalogue.mjs"));
  cpSync(join(root, "catalogue"), join(dir, "catalogue"), { recursive: true });
  symlinkSync(join(root, "dist"), join(dir, "dist"), "dir");
  return dir;
};
const build = (dir: string, serial: string) =>
  spawnSync(process.execPath, [join(dir, "scripts", "build-catalogue.mjs"), serial], { encoding: "utf8" });

describe.skipIf(!built)("scripts/build-catalogue.mjs", () => {
  it("refuses a serial below the published one before writing any file", () => {
    const dir = scratch();
    try {
      const indexPath = join(dir, "catalogue", "index.json");
      const index = JSON.parse(readFileSync(indexPath, "utf8"));
      writeFileSync(indexPath, JSON.stringify({ ...index, serial: 2, bundle: "releases/2.json" }, null, 2) + "\n");
      const kindFile = join(dir, "catalogue", "kinds", "listens", "1.schema.json");
      writeFileSync(kindFile, "sentinel");
      const before = readFileSync(indexPath, "utf8");

      const r = build(dir, "1");
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("serial 1 is below the published serial 2");
      expect(readFileSync(indexPath, "utf8")).toBe(before);
      expect(readFileSync(kindFile, "utf8")).toBe("sentinel");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rebuilds the published serial unchanged", () => {
    const dir = scratch();
    try {
      const indexPath = join(dir, "catalogue", "index.json");
      const before = readFileSync(indexPath, "utf8");
      const serial = String(JSON.parse(before).serial);
      const r = build(dir, serial);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(readFileSync(indexPath, "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
