// SOC 2 CC6.6, CC6.7: the headers every response carries.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import config from "../../next.config";

test("every response is HTTPS only, cannot be framed or sniffed, and only this site gets the microphone", async () => {
  const rules = await config.headers!();
  const all = rules.find((r) => r.source === "/:path*")!;
  const h = Object.fromEntries(all.headers.map((x) => [x.key, x.value]));
  expect(h["Strict-Transport-Security"]).toContain("max-age=63072000");
  expect(h["X-Frame-Options"]).toBe("DENY");
  expect(h["X-Content-Type-Options"]).toBe("nosniff");
  expect(h["Permissions-Policy"]).toBe("microphone=(self), camera=(), geolocation=()");
  expect(config.poweredByHeader).toBe(false);
});

test("running the app never writes into AGENTS.md, so agents only follow what a person wrote", () => {
  expect([config.agentRules, config.experimental?.agentUpgrade]).toEqual([false, false]);
  expect(readFileSync("AGENTS.md", "utf8")).not.toContain("<!-- BEGIN:");
});

test("the content policy is exactly this one, so widening it is a decision someone reviews", async () => {
  const [{ headers }] = await config.headers!();
  expect(headers.find((x) => x.key === "Content-Security-Policy")!.value.split("; ")).toEqual([
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ]);
});
