// Which mode the app runs in, decided once at start-up from the environment.
// "local" turns on the sign-in shortcut (the link opens instead of being emailed) and allows a
// non-secure cookie, so it is only ever true on a developer's machine: synthetic services, the in-process
// database and a dev build. Synthetic services pointed at a real database refuse to run: every page that needs them fails.
type Env = Record<string, string | undefined>;

/** Everything runs on this machine with no keys. "fake" is the setting's older name and still works. */
export const synthetic = (env: Env): boolean => ["synthetic", "fake"].includes(env.PROVIDERS ?? "synthetic");

export function runMode(env: Env): { local: boolean } {
  const onThisMachine = synthetic(env);
  if (onThisMachine && env.DATABASE_URL) {
    throw new Error("DATABASE_URL is set but services are synthetic: set PROVIDERS=live (and every key in .env.example) to run against a real database");
  }
  return { local: onThisMachine && !env.DATABASE_URL && env.NODE_ENV !== "production" };
}
