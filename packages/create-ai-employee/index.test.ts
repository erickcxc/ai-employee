import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fieldKey } from "@/db/crypto";
// @ts-expect-error plain JavaScript, so it runs on Node with nothing installed
import { create, localEnv } from "./index.mjs";

const EXAMPLE = readFileSync(".env.example", "utf8");
let root = "";
let said: string[] = [];
let ran: string[] = [];
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "create-")); said = []; ran = []; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A small archive in GitHub's shape: everything inside one top folder. */
function archive() {
  const top = join(root, "src", "ai-employee-abc");
  mkdirSync(top, { recursive: true });
  writeFileSync(join(top, ".env.example"), EXAMPLE);
  return spawnSync("tar", ["-czf", "-", "-C", join(root, "src"), "ai-employee-abc"]).stdout;
}
const machine = ({ bun = true, fails = "" } = {}) => ({
  download: async () => archive(),
  run: (cmd: string, args: string[], options: object) => {
    ran.push([cmd, ...args].join(" "));
    return cmd === "tar" ? spawnSync(cmd, args, options).status === 0 : args.join(" ") !== fails;
  },
  has: () => bun,
  say: (line: string) => { said.push(line); },
});

describe("npm create ai-employee", () => {
  test("unpacks the project, writes secrets only this user can read, installs and seeds", async () => {
    const dir = join(root, "mine");
    expect(await create(dir, machine())).toBe(0);
    expect(ran.slice(1)).toEqual(["bun install", "bun run db:seed"]);
    expect(statSync(join(dir, ".env.local")).mode & 0o777).toBe(0o600);
    expect(said.join("\n")).toContain("bun dev");
  });

  test("unpacks the download itself, whatever this machine's default archive is", async () => {
    const before = process.env.TAPE;
    process.env.TAPE = join(root, "no-such-tape");
    try {
      const m = machine();
      expect(await create(join(root, "mine"), { ...m, run: (c: string, a: string[], o: object) => m.run(c, a, { ...o, env: process.env }) })).toBe(0);
    } finally {
      if (before === undefined) delete process.env.TAPE;
      else process.env.TAPE = before;
    }
  });

  test("the secrets are ones the app accepts, new every time, and never printed", async () => {
    const read = (env: string) => Object.fromEntries(env.split("\n").filter((l) => /^[A-Z]/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const [a, b] = [read(localEnv(EXAMPLE)), read(localEnv(EXAMPLE))];
    expect(fieldKey({ ...a, PROVIDERS: "live" })).toHaveLength(32);
    expect(a.SESSION_SECRET.length).toBeGreaterThanOrEqual(32);
    expect([a.SESSION_SECRET === b.SESSION_SECRET, a.FIELD_KEY === b.FIELD_KEY, a.SESSION_SECRET === a.FIELD_KEY]).toEqual([false, false, false]);
    expect(a.PROVIDERS).toBe("synthetic");
    await create(join(root, "mine"), machine());
    const kept = read(readFileSync(join(root, "mine", ".env.local"), "utf8"));
    for (const secret of [kept.SESSION_SECRET, kept.FIELD_KEY]) expect(said.join("\n")).not.toContain(secret);
  });

  test("never writes into a folder that already has files", async () => {
    const dir = join(root, "taken");
    mkdirSync(dir);
    writeFileSync(join(dir, "notes.txt"), "mine");
    expect(await create(dir, machine())).toBe(1);
    expect(readdirSync(dir)).toEqual(["notes.txt"]);
    expect(ran).toEqual([]);
  });

  test("without Bun it still sets up the project and says exactly what to run", async () => {
    expect(await create(join(root, "mine"), machine({ bun: false }))).toBe(0);
    expect(existsSync(join(root, "mine", ".env.local"))).toBe(true);
    for (const line of ["https://bun.sh", "bun install", "bun run db:seed", "bun dev"]) expect(said.join("\n")).toContain(line);
  });

  test("a step that fails stops there and says so", async () => {
    expect(await create(join(root, "mine"), machine({ fails: "install" }))).toBe(1);
    expect(ran.at(-1)).toBe("bun install");
    expect(said.at(-1)).toContain('"bun install" failed');
  });
});
