// AGPL-3.0 §13: the panel and the player link to the source of the version that runs. The build says which commit that is;
// an app or a changed Loge says where its own source is.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SOURCE_URL, sourceUrl } from "../player/src/lib/source.ts";

const REPO = "https://github.com/loge-media/loge";
const commit = "0123456789abcdef0123456789abcdef01234567";

describe("the link to the source", () => {
  it("leads to the commit of the build, and to the repository without one", () => {
    expect(sourceUrl(undefined, commit)).toBe(`${REPO}/tree/${commit}`);
    for (const none of [undefined, "", "main", "0123456", `${commit}/../x`])
      expect(sourceUrl(undefined, none)).toBe(REPO);
    expect(SOURCE_URL).toBe(REPO);
  });

  it("is the own source of an app or a changed Loge, when it says so", () => {
    expect(sourceUrl("https://example.org/app/tree/v1", commit)).toBe("https://example.org/app/tree/v1");
    for (const bad of ["", "javascript:alert(1)", "http://example.org"]) expect(sourceUrl(bad)).toBe(REPO);
  });

  it("gets its commit from every build that is passed on", () => {
    expect(readFileSync("Dockerfile", "utf8")).toMatch(/ARG LOGE_COMMIT=""\nRUN VITE_LOGE_COMMIT="\$LOGE_COMMIT"/);
    // both images of CI, the tested one and the pushed one
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(ci.match(/uses: docker\/build-push-action/g)).toHaveLength(2);
    expect(ci.match(/build-args: LOGE_COMMIT=\$\{\{ github\.sha \}\}/g)).toHaveLength(2);
    expect(readFileSync("scripts/desktop/build.ts", "utf8")).toContain("VITE_LOGE_COMMIT: commit()");
  });
});
