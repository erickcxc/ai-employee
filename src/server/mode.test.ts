import { describe, expect, test } from "bun:test";
import { fieldKey } from "@/db/crypto";
import { providers } from "@/providers";
import { runMode } from "./mode";

describe("run mode", () => {
  test("the setting's older name still works everywhere, and any other word is refused", () => {
    for (const PROVIDERS of ["synthetic", "fake", undefined]) {
      expect(runMode({ PROVIDERS, NODE_ENV: "development" }).local).toBe(true);
      expect(runMode({ PROVIDERS, NODE_ENV: "production" }).local).toBe(false);
      expect(() => runMode({ PROVIDERS, DATABASE_URL: "postgres://h/db" })).toThrow("PROVIDERS=live");
      expect(() => fieldKey({ PROVIDERS, DATABASE_URL: "postgres://h/db" })).toThrow("the public dev key never touches a real database");
      expect(providers({ PROVIDERS }).sms.kind).toBe("fake");
      expect(fieldKey({ PROVIDERS })).toEqual(fieldKey({ PROVIDERS: "synthetic" }));
    }
    for (const PROVIDERS of ["Synthetic", "demo", ""]) {
      expect(runMode({ PROVIDERS, NODE_ENV: "development" }).local).toBe(false);
      expect(() => providers({ PROVIDERS })).toThrow('PROVIDERS must be "synthetic" or "live"');
      expect(() => fieldKey({ PROVIDERS })).toThrow("FIELD_KEY");
    }
  });

  test("the sign-in shortcut is for a local machine only: synthetic services, no real database, not a production build", () => {
    expect(runMode({ PROVIDERS: "synthetic", NODE_ENV: "development" }).local).toBe(true);
    expect(runMode({ NODE_ENV: "development" }).local).toBe(true);
    expect(runMode({ PROVIDERS: "synthetic", NODE_ENV: "production" }).local).toBe(false);
    expect(runMode({ PROVIDERS: "live", OPENAI_API_KEY: "x", DATABASE_URL: "postgres://h/db", NODE_ENV: "development" }).local).toBe(false);
  });

  test("synthetic services against a real database refuse to run, so a deployment never runs with the shortcut or the dev key", () => {
    expect(() => runMode({ DATABASE_URL: "postgres://h/db" })).toThrow("PROVIDERS=live");
    expect(() => runMode({ PROVIDERS: "synthetic", DATABASE_URL: "postgres://h/db", NODE_ENV: "production" })).toThrow("PROVIDERS=live");
  });
});
