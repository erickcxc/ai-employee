// Recorded embeddings for the knowledge eval. One live run calls the real model, through a hard call
// and size cap, and saves every vector it got, keyed by a hash of the text. Every later run, CI
// included, replays those vectors with no network and no key: same vectors, same results, no spend.
// Vectors are stored as float32, which is what pgvector keeps anyway, and the recording run uses the
// stored copy too, so a replay reproduces the live run exactly.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EMBED_DIMS, type Embedder } from "../../src/providers";

export const FIXTURE = join(import.meta.dir, "embeddings.live.json");
type File = { model: string; dims: number; vectors: Record<string, string> };

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const encode = (v: number[]) => Buffer.from(new Float32Array(v).buffer).toString("base64");
const decode = (s: string) => {
  // Copied into a fresh buffer: a pooled Buffer may not sit on a 4-byte boundary.
  return Array.from(new Float32Array(new Uint8Array(Buffer.from(s, "base64")).buffer));
};

/** Stops a runaway loop from spending: throws once either cap would be passed, before the call. */
export function capped(inner: Embedder, caps: { calls: number; chars: number }): Embedder & { used: { calls: number; chars: number } } {
  const used = { calls: 0, chars: 0 };
  return {
    ...inner,
    used,
    async embed(texts) {
      const chars = texts.reduce((n, t) => n + t.length, 0);
      if (used.calls + 1 > caps.calls || used.chars + chars > caps.chars) {
        throw new Error(`embedding cap reached (${used.calls} calls, ${used.chars} chars used; caps ${caps.calls} calls, ${caps.chars} chars)`);
      }
      used.calls++;
      used.chars += chars;
      return inner.embed(texts);
    },
  };
}

/** Replays recorded vectors. With `live`, texts not yet recorded are embedded once and recorded;
 *  without it, a text with no recording is an error, never a silent fallback. */
export function recorded(opts: { model: string; live?: Embedder; file?: string }): Embedder & { save(): number } {
  const file = opts.file ?? FIXTURE;
  const data: File = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { model: opts.model, dims: EMBED_DIMS, vectors: {} };
  if (data.model !== opts.model || data.dims !== EMBED_DIMS) throw new Error(`fixture is ${data.model}/${data.dims}, wanted ${opts.model}/${EMBED_DIMS}`);
  return {
    // Real model vectors, so search treats them as live: nearest neighbours and the cosine gate apply.
    kind: "live",
    model: opts.model,
    dims: EMBED_DIMS,
    async embed(texts) {
      const missing = [...new Set(texts.filter((t) => !data.vectors[sha(t)]))];
      if (missing.length) {
        if (!opts.live) throw new Error(`no recorded embedding for ${missing.length} text(s); run bun run eval:knowledge --live`);
        const got = await opts.live.embed(missing);
        missing.forEach((t, i) => (data.vectors[sha(t)] = encode(got[i])));
      }
      return texts.map((t) => decode(data.vectors[sha(t)]));
    },
    save() {
      // Sorted keys, so a re-record that changes nothing leaves the file byte-identical.
      const vectors = Object.fromEntries(Object.entries(data.vectors).sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(file, `${JSON.stringify({ model: data.model, dims: data.dims, vectors }, null, 1)}\n`);
      return Object.keys(vectors).length;
    },
  };
}
