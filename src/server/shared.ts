// Next.js loads pages and API routes as separate copies of the same module, so a module variable is not
// one per process. With the in-process database that meant two databases: a page could not see what a
// route had saved. Anything that must exist once is kept on globalThis instead.
const store = globalThis as typeof globalThis & { aiEmployee?: Map<string, unknown> };

export function shared<T>(name: string, make: () => T): T {
  const all = (store.aiEmployee ??= new Map());
  if (!all.has(name)) all.set(name, make());
  return all.get(name) as T;
}
