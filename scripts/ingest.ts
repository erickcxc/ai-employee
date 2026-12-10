// Loads knowledge/brightwater into knowledge search. Run after every deploy: unchanged docs are skipped
// by hash, so a run with nothing new writes nothing. --dry-run reports what would change and writes nothing.
import { join } from "node:path";
import { openDb } from "../src/db";
import { BRIGHTWATER } from "../src/db/seed";
import { ingest, readCorpus } from "../src/knowledge/ingest";
import { providers } from "../src/providers";

const dryRun = process.argv.includes("--dry-run");
const businessId = process.env.BUSINESS_ID || BRIGHTWATER;
const dir = join(process.cwd(), process.env.KNOWLEDGE_DIR || "knowledge/brightwater");
const db = await openDb({ url: process.env.DATABASE_URL || undefined, dataDir: ".data/pg" });
await db.migrate();
const report = await ingest(db, { businessId, docs: await readCorpus(dir), embedder: providers().embedder, dryRun });
console.log(JSON.stringify(report, null, 2));
await db.close();
if (report.rejected.length || report.embedError) process.exitCode = 1;
