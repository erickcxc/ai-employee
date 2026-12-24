// Which mode the app runs in, decided once at start-up from the environment and what was built from it.
// "local" turns on the sign-in shortcut (the link opens instead of being emailed) and allows a
// non-secure cookie, so it is only ever true on a developer's machine: a dev build on the in-process
// database, with a model key as the only real thing connected. Synthetic services pointed at a real
// database refuse to run: every page that needs them fails.
type Env = Record<string, string | undefined>;

/** Everything runs on this machine with no keys. "fake" is the setting's older name and still works. */
export const synthetic = (env: Env): boolean => ["synthetic", "fake"].includes(env.PROVIDERS ?? "synthetic");

const MODELS = ["voice", "llm", "embedder"];
const NOT_REAL = ["fake", "off"];

export function runMode(env: Env, providers: object): { local: boolean } {
  if (synthetic(env) && env.DATABASE_URL) {
    throw new Error("DATABASE_URL is set but services are synthetic: set PROVIDERS=live (and every key in .env.example) to run against a real database");
  }
  // Read from what was built, not from the settings, so a new provider ends the shortcut by itself.
  const onlyModels = Object.entries(providers as Record<string, { kind: string }>).every(([name, p]) => MODELS.includes(name) || NOT_REAL.includes(p.kind));
  return { local: onlyModels && !env.DATABASE_URL && env.NODE_ENV === "development" };
}

/** The shortcut also needs the page to be opened at a localhost address. That stops a browser that got here
 *  under another name: the network, most tunnels, another site pointed at this address. It is a second
 *  layer only. The Host header is the client's word, and a proxy can rewrite it. */
export const openedHere = (host: string | null): boolean => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? "");
