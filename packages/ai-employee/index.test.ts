import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import setup from "../create-ai-employee/package.json";
import pkg from "./package.json";

/** Both packages laid out the way npm installs them. */
let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "npx-"));
  for (const name of ["ai-employee", "create-ai-employee"]) cpSync(join("packages", name), join(root, "node_modules", name), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const npx = (...args: string[]) => spawnSync("node", [join(root, "node_modules", "ai-employee", pkg.bin["ai-employee"]), ...args], { cwd: root, encoding: "utf8" });

describe("npx ai-employee", () => {
  test("passes the folder through, and the setup's refusal comes back as a failure", () => {
    mkdirSync(join(root, "my shop"));
    writeFileSync(join(root, "my shop", "notes.txt"), "mine");
    const { status, stdout } = npx("my shop");
    expect(status).toBe(1);
    expect(stdout).toContain("my shop already has files in it");
    expect(readdirSync(join(root, "my shop"))).toEqual(["notes.txt"]);
  });

  test("help exits clean, and too many folders does not", () => {
    expect(npx("--help").status).toBe(0);
    expect(npx("one", "two").status).toBe(1);
  });

  test("the version it asks npm for includes the setup in this repo", () => {
    expect(Bun.semver.satisfies(setup.version, pkg.dependencies["create-ai-employee"])).toBe(true);
  });
});
