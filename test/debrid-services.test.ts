import { expect, it } from "vitest";
import { DEBRID_SERVICES, debridService } from "../src/debridServices.ts";

it("never passes on a referral code from the catalog's sign-up links", () => {
  for (const s of DEBRID_SERVICES) {
    const link = debridService(s.id, {
      signUpText: "[Sign up here](https://signup.example/id/CODE?ref=CODE)",
    }).signUpUrl;
    expect(link).toBe(s.signUpUrl);
    expect(new URL(link ?? "").search + new URL(link ?? "").hash).toBe("");
  }
  const other = {
    name: "Fixture service",
    signUpText: "No account? [Sign up here](https://signup.example/id/CODE?ref=CODE#CODE) or use my code `CODE`.",
    credentials: [{ description: "Obtain it from [here](https://signup.example/#/account)" }],
  };
  expect(debridService("fixture", other)).toEqual({
    id: "fixture",
    name: "Fixture service",
    signUpUrl: "https://signup.example/",
    // the fragment is part of the page there, and a key page has no referral
    keyUrl: "https://signup.example/#/account",
    tested: false,
  });
});

it("copes with a service the catalog says nothing about", () => {
  expect(debridService("fixture", undefined)).toEqual({
    id: "fixture",
    name: "fixture",
    signUpUrl: null,
    keyUrl: null,
    tested: false,
  });
  expect(debridService("fixture", { signUpText: "Ask your administrator." }).signUpUrl).toBeNull();
});
