import { expect, test } from "bun:test";

type Shared = typeof import("./shared");
// A query string makes the loader treat each import as its own module, as Next.js does for pages and routes.
const copy = (n: number) => import(`./shared.ts?copy=${n}`) as Promise<Shared>;

test("two copies of the module share one value, made once", async () => {
  const [page, route] = await Promise.all([copy(1), copy(2)]);
  expect(page.shared).not.toBe(route.shared);
  let made = 0;
  const make = () => ({ n: ++made });
  expect(page.shared("shared-test", make)).toBe(route.shared("shared-test", make));
  expect(made).toBe(1);
});
