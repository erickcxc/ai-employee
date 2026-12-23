// Controls as code for the docs themselves: the controls matrix, the risk register and the data
// inventory point at real files and real tests, so the evidence a reviewer is shown cannot drift
// away from the code. Rename a test or a file and this fails until the docs are updated.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RETENTION } from "./retention";

const DOCS = "docs/compliance";
const read = (f: string) => readFileSync(f, "utf8");
const allDocs = () => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".md")) out.push(join(dir, e.name));
    }
  };
  walk(DOCS);
  return out;
};
// These cite files and tests the same way, so they are held to the same rule.
const citingDocs = () => [...allDocs(), "AGENTS.md", "CONTRIBUTING.md"];

// A test is cited as `path/to/file.test.ts` "the test's exact name".
const TEST_REF = /`([\w./-]+\.test\.ts)` "([^"]+)"/g;
// A file is cited as `src/...`, `db/...`, `.github/...` and so on.
const FILE_REF = /`((?:src|db|docs|scripts|evals|\.github)\/[\w./[\]()-]+|[A-Z]+\.md|\.env\.example|next\.config\.ts|vercel\.json)`/g;

// A claim of SOC 2 compliance, certification or readiness, in any of the usual phrasings:
// "SOC 2 [Type II] [audit-]ready", "SOC 2 compliance certified", "ready for SOC 2" and the like.
const CLAIM_WORD = "(?:compliant|compliance(?:[\\s-]+certified)?|certified|certification|ready|readiness)";
const SOC2_CLAIM = new RegExp(
  `SOC ?2(?:\\s+Type\\s+(?:I{1,2}|[12]))?[\\s-]+(?:audit[\\s-]+)?${CLAIM_WORD}\\b|\\b${CLAIM_WORD}\\s+(?:for\\s+)?(?:a\\s+)?SOC ?2`,
  "i",
);

describe("the compliance docs", () => {
  test("exist: the README, controls matrix, data inventory, subprocessors, risk register, restore runbook and policies", () => {
    for (const f of ["README.md", "controls.md", "data-inventory.md", "subprocessors.md", "risks.md", "backup-restore.md"]) {
      expect(existsSync(join(DOCS, f))).toBe(true);
    }
    for (const p of ["access-control", "change-management", "incident-response", "vendor-management", "data-retention", "backup-and-recovery"]) {
      expect(existsSync(join(DOCS, "policies", `${p}.md`))).toBe(true);
    }
  });

  test("every test they cite exists, by file and exact name", () => {
    const missing: string[] = [];
    let cited = 0;
    for (const doc of citingDocs()) {
      for (const [, file, name] of read(doc).matchAll(TEST_REF)) {
        cited++;
        if (!existsSync(file) || !read(file).includes(`test("${name}"`)) missing.push(`${doc}: ${file} "${name}"`);
      }
    }
    expect(missing).toEqual([]);
    expect(cited).toBeGreaterThan(40);
  });

  test("every file they cite exists", () => {
    const missing: string[] = [];
    for (const doc of citingDocs()) {
      for (const [, file] of read(doc).matchAll(FILE_REF)) if (!existsSync(file)) missing.push(`${doc}: ${file}`);
    }
    expect(missing).toEqual([]);
  });

  test("every command the guides give is a real script or file", () => {
    const scripts = JSON.parse(read("package.json")).scripts;
    for (const doc of ["AGENTS.md", "CONTRIBUTING.md"]) {
      // `bun install` and `bun test` are Bun's own. The rest are package scripts or files in scripts/.
      const given = [...read(doc).matchAll(/\bbun (?:run )?([\w:./-]+)/g)].map((m) => m[1]).filter((c) => !["install", "test"].includes(c));
      expect(given).not.toEqual([]);
      expect(given.filter((c) => !scripts[c] && !(c.startsWith("scripts/") && existsSync(c)))).toEqual([]);
    }
  });

  test("the data inventory covers every table in the schema", () => {
    const inventory = read(join(DOCS, "data-inventory.md"));
    const tables = readdirSync("db/migrations")
      .flatMap((f) => [...read(join("db/migrations", f)).matchAll(/create table (\w+)/g)].map((m) => m[1]));
    expect(tables.length).toBeGreaterThan(10);
    expect(tables.filter((t) => !inventory.includes(`\`${t}\``))).toEqual([]);
  });

  test("the retention periods in the docs match the code that enforces them", () => {
    const inventory = read(join(DOCS, "data-inventory.md"));
    expect(inventory).toContain(`${RETENTION.transcriptDays} days`);
    expect(inventory).toContain(`${RETENTION.sessionDays} days`);
    expect(inventory).toContain(`${RETENTION.unmatchedEmailDays} days when it belongs to no customer`);
  });

  test("never claim SOC 2 compliance, certification or readiness: a repo cannot have any of them", () => {
    // Scanned: the compliance docs, the root README, the package description and the app's own copy
    // under src/app. Other source files are not scanned.
    const app = readdirSync("src/app", { recursive: true, encoding: "utf8" })
      .filter((f) => /\.(tsx?|md)$/.test(f))
      .map((f) => join("src/app", f));
    const claims = [...allDocs(), "README.md", "package.json", ...app].filter((d) => SOC2_CLAIM.test(read(d)));
    expect(claims).toEqual([]);
  });

  test("the claim guard catches the phrasings it promises to", () => {
    for (const bad of ["SOC 2 ready", "SOC2-compliant", "SOC 2 Type II ready", "SOC 2 Type 2 compliant", "SOC 2 audit-ready", "ready for SOC 2", "SOC 2 compliance certified"])
      expect(SOC2_CLAIM.test(bad)).toBe(true);
    for (const ok of ["controls mapped to the SOC 2 criteria", "the technical controls a SOC 2 audit looks for"])
      expect(SOC2_CLAIM.test(ok)).toBe(false);
  });
});
