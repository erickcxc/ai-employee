#!/usr/bin/env node
// npm create ai-employee: a working copy of ai-employee with sample data and no keys.
// It downloads one fixed commit, the one this version was tested with, writes fresh secrets to
// .env.local, installs and seeds. It sends nothing anywhere and has no dependencies.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COMMIT = "d0502aa394402ad1c9930564b2327513a723aadc";
const SOURCE = `https://codeload.github.com/erickcxc/ai-employee/tar.gz/${COMMIT}`;

/** .env.example with its two local secrets filled in. Every other value is left for the owner. */
export function localEnv(example, random = randomBytes) {
  let env = example;
  for (const name of ["SESSION_SECRET", "FIELD_KEY"]) {
    const blank = new RegExp(`^${name}=$`, "m");
    if (!blank.test(env)) throw new Error(`.env.example has no blank ${name}`);
    env = env.replace(blank, `${name}=${random(32).toString("base64")}`);
  }
  return env;
}

const system = {
  async download() {
    const res = await fetch(SOURCE);
    if (!res.ok) throw new Error(`could not download the project (GitHub answered ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  },
  run: (cmd, args, options) => spawnSync(cmd, args, { stdio: ["pipe", "inherit", "inherit"], ...options }).status === 0,
  has: (cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0,
  say: console.log,
};

/** Returns the exit code. */
export async function create(target, { download, run, has, say } = system) {
  const dir = resolve(target || "ai-employee");
  const name = basename(dir);
  if (existsSync(dir) && readdirSync(dir).length) {
    say(`${dir} already has files in it. Pick another name: npm create ai-employee my-employee`);
    return 1;
  }

  say(`Setting up ai-employee in ${dir}`);
  const archive = await download();
  mkdirSync(dir, { recursive: true });
  if (!run("tar", ["-xzf", "-", "--strip-components=1", "-C", dir], { input: archive })) {
    say(`Could not unpack the project into ${dir}. This needs the tar command. Delete that folder before you try again.`);
    return 1;
  }
  writeFileSync(join(dir, ".env.local"), localEnv(readFileSync(join(dir, ".env.example"), "utf8")), { mode: 0o600 });

  const steps = [["install"], ["run", "db:seed"]];
  const start = [`cd "${target || name}"`, "bun dev"];
  if (!has("bun")) {
    say(`\nOne thing is missing: Bun (https://bun.sh). Install it, then:\n\n  ${[start[0], ...steps.map((s) => `bun ${s.join(" ")}`), start[1]].join("\n  ")}\n`);
    return 0;
  }
  for (const step of steps) {
    if (run("bun", step, { cwd: dir })) continue;
    say(`\n"bun ${step.join(" ")}" failed. The project is in ${dir}: fix the error above and run it again there.`);
    return 1;
  }
  say(`\nReady. No keys needed: every outside service is synthetic.\n\n  ${start.join("\n  ")}\n\nOpen http://localhost:3000 and choose Team app sign in. The sample owner is sam@brightwater.example`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args[0]?.startsWith("-")) {
    console.log("Usage: npm create ai-employee [folder]");
    process.exitCode = args[0] === "--help" || args[0] === "-h" ? 0 : 1;
  } else {
    process.exitCode = await create(args[0]).catch((e) => {
      console.error(e instanceof Error ? e.message : e);
      return 1;
    });
  }
}
