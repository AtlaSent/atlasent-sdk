import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8")) as T;
}

interface HonoDependencyMetadata {
  devDependencies: { hono: string };
  peerDependencies: { hono: string };
}

interface Lockfile {
  packages: {
    "": HonoDependencyMetadata;
    "node_modules/hono": { version: string };
  };
}

describe("Hono dependency compatibility", () => {
  it("qualifies the installed Hono major declared by the optional peer", () => {
    const manifest = readJson<HonoDependencyMetadata>("../package.json");
    const lockfile = readJson<Lockfile>("../package-lock.json");
    const installed = readJson<{ version: string }>("../node_modules/hono/package.json");

    // A single installed version qualifies a single declared major. If support
    // grows to more majors, add corresponding native test matrix coverage.
    const peerMajor = /^\^(\d+)\.\d+\.\d+$/.exec(manifest.peerDependencies.hono);
    const devMajor = /^\^(\d+)\.\d+\.\d+$/.exec(manifest.devDependencies.hono);
    expect(peerMajor, "expected a single-major Hono peer range").not.toBeNull();
    expect(devMajor, "expected a single-major Hono development range").not.toBeNull();
    expect(devMajor?.[1]).toBe(peerMajor?.[1]);

    expect(lockfile.packages[""].devDependencies.hono).toBe(manifest.devDependencies.hono);
    expect(lockfile.packages[""].peerDependencies.hono).toBe(manifest.peerDependencies.hono);
    expect(installed.version).toBe(lockfile.packages["node_modules/hono"].version);
    expect(installed.version.split(".")[0]).toBe(peerMajor?.[1]);
  });
});
