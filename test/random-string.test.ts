import * as crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { setupToken } from "../src/panel/auth.ts";
import { password, randomString } from "../src/secrets.ts";

// `randomInt` is wrapped so the test can see how each character is drawn; it still returns real random numbers.
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomInt: vi.fn(real.randomInt) };
});
const randomInt = vi.mocked(crypto.randomInt) as unknown as ReturnType<typeof vi.fn>;
const real = await vi.importActual<typeof import("node:crypto")>("node:crypto");

const ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

describe("random strings without modulo bias (#14)", () => {
  it("makes a password of the asked length from the readable alphabet only", () => {
    const p = password(20);
    expect(p).toHaveLength(20);
    for (const ch of p) expect(ALPHABET).toContain(ch);
    expect(password()).toHaveLength(20);
  });

  it("draws every character with randomInt over the alphabet's length, not from a byte modulo its length", () => {
    randomInt.mockClear();
    password(17);
    expect(randomInt).toHaveBeenCalledTimes(17);
    for (const call of randomInt.mock.calls) expect(call).toEqual([ALPHABET.length]);
  });

  it("maps each drawn number to its own character, so every character can come up", () => {
    let i = 0;
    randomInt.mockImplementation(((n: number) => i++ % n) as never);
    try {
      expect(randomString("abc", 7)).toBe("abcabca");
      i = 0;
      expect(password(ALPHABET.length)).toBe(ALPHABET);
    } finally {
      randomInt.mockImplementation(real.randomInt as never);
    }
  });

  it("keeps the setup token's format, without I, O, 0 or 1", () => {
    for (let n = 0; n < 50; n++) {
      const t = setupToken();
      expect(t).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    }
  });
});
