// AGPL-3.0 §13: the panel and the player link to the source of the version that runs. The build says where that is; an app or
// a changed Loge names its own.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SOURCE_URL, sourceUrl } from "../player/src/lib/source.ts";
import { sourceAddress } from "../scripts/desktop/source.ts";

const REPO = "https://github.com/loge-media/loge";
const commit = "0123456789abcdef0123456789abcdef01234567";

describe("the link to the source", () => {
  it("is the address of the build, and the repository without one", () => {
    expect(sourceUrl("https://example.org/app/tree/v1")).toBe("https://example.org/app/tree/v1");
    for (const bad of [undefined, "", "javascript:alert(1)", "http://example.org"]) expect(sourceUrl(bad)).toBe(REPO);
    expect(SOURCE_URL).toBe(REPO);
  });

  it("comes from CI for both images, the tested one and the pushed one, and names the repository that builds", () => {
    expect(readFileSync("Dockerfile", "utf8")).toMatch(/ARG LOGE_SOURCE=""\nRUN VITE_LOGE_SOURCE="\$LOGE_SOURCE"/);
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    const arg =
      "build-args: LOGE_SOURCE=$" + "{{ github.server_url }}/$" + "{{ github.repository }}/tree/$" + "{{ github.sha }}";
    expect(ci.split("uses: docker/build-push-action")).toHaveLength(3);
    expect(ci.split(arg)).toHaveLength(3);
  });

  describe("of a desktop package", () => {
    const git =
      ({ changed = "", origin = `${REPO}.git`, on = "  origin/master" } = {}) =>
      (...args: string[]) =>
        ({ status: changed, "rev-parse": commit, remote: origin, branch: on })[args[0] ?? ""] ?? "";

    it("names the commit that is published", () => {
      expect(sourceAddress({}, git())).toBe(`${REPO}/tree/${commit}`);
      expect(sourceAddress({}, git({ origin: "git@github.com:loge-media/loge.git" }))).toBe(`${REPO}/tree/${commit}`);
    });

    it("names no commit that nobody can open", () => {
      expect(sourceAddress({}, git({ changed: " M src/main.ts" }))).toBe("");
      expect(sourceAddress({}, git({ on: "" }))).toBe("");
      expect(sourceAddress({}, git({ origin: "https://example.org/fork.git" }))).toBe("");
      const none = () => {
        throw new Error("not a git repository");
      };
      expect(sourceAddress({}, none)).toBe("");
    });

    it("names the repository of the run on GitHub, and before all the address it is given", () => {
      const run = {
        GITHUB_ACTIONS: "true",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "example/fork",
      };
      // a tag's checkout knows no branch
      expect(sourceAddress(run, git({ on: "" }))).toBe(`https://github.com/example/fork/tree/${commit}`);
      const own = { ...run, VITE_LOGE_SOURCE: "https://example.org/mine" };
      expect(sourceAddress(own, git({ changed: "x" }))).toBe("https://example.org/mine");
    });
  });
});
