#!/usr/bin/env node
// npx ai-employee: runs create-ai-employee, so the setup lives in one place.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const setup = createRequire(import.meta.url).resolve("create-ai-employee/index.mjs");
process.exitCode = spawnSync(process.execPath, [setup, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1;
