// Hardware transcoding: the render node of the chosen card, and only the codecs it decodes (#31). The cards and their
// vainfo output are made up here, except fixtures/vainfo-intel-uhd-630.txt: what Jellyfin 12.2's own vainfo said about a
// real card, with the arguments Loge uses.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { decodersFrom, type Gpu, renderNode, scanDrm } from "../src/hardware.ts";
import { transcoding } from "../src/wire/jellyfin.ts";

const lines = (names: string[], entry: string) =>
  names.map((n) => `      ${`VAProfile${n}`.padEnd(32)}:\t${entry}`).join("\n");
const vainfo = (decode: string[], encode: string[] = []) =>
  `Trying display: drm
libva info: VA-API version 1.22.0
vainfo: Supported profile and entrypoints
${lines(["None"], "VAEntrypointVideoProc")}
${lines(decode, "VAEntrypointVLD")}
${lines(encode, "VAEntrypointEncSliceLP")}
`;
const INTEL_OLD = ["MPEG2Simple", "MPEG2Main", "H264Main", "H264High", "VC1Advanced", "JPEGBaseline", "VP8Version0_3"];
const INTEL = [...INTEL_OLD, "HEVCMain", "HEVCMain10", "VP9Profile0", "VP9Profile2"];
const AMD = ["MPEG2Main", "VC1Main", "H264Main", "HEVCMain", "HEVCMain10", "VP9Profile0", "VP9Profile2", "AV1Profile0"];

describe("decodersFrom", () => {
  it("names what the card decodes, in Jellyfin's words", () => {
    expect(decodersFrom(vainfo(INTEL))).toEqual({
      codecs: ["h264", "hevc", "mpeg2video", "vc1", "vp8", "vp9"],
      hevc10: true,
      vp9_10: true,
    });
    expect(decodersFrom(vainfo([...INTEL, "AV1Profile0"])).codecs).toContain("av1");
    expect(decodersFrom(vainfo(AMD)).codecs).toEqual(["h264", "hevc", "mpeg2video", "vc1", "vp9", "av1"]);
    expect(decodersFrom(vainfo([...INTEL_OLD, "HEVCMain", "VP9Profile0"]))).toMatchObject({
      hevc10: false,
      vp9_10: false,
    });
  });

  it("reads what a real Intel UHD 630 answers: 10 bit yes, AV1 no", () => {
    const real = readFileSync(new URL("fixtures/vainfo-intel-uhd-630.txt", import.meta.url), "utf8");
    expect(decodersFrom(real)).toEqual({
      codecs: ["h264", "hevc", "mpeg2video", "vc1", "vp8", "vp9"],
      hevc10: true,
      vp9_10: true,
    });
  });

  it("does not take an encoder or an error for a decoder", () => {
    const nothing = { codecs: [], hevc10: false, vp9_10: false };
    expect(decodersFrom(vainfo([], ["H264Main", "HEVCMain10", "AV1Profile0"]))).toEqual(nothing);
    expect(decodersFrom("Trying display: drm\nFailed to open the given device!\n")).toEqual(nothing);
  });
});

const gpu = (vendor: Gpu["vendor"], n: number, id = "0x0001"): Gpu => ({
  node: `/dev/dri/renderD${n}`,
  vendor,
  driver: "",
  id,
});

describe("renderNode", () => {
  it("takes the card the choice is for", () => {
    expect(renderNode([gpu("nvidia", 128), gpu("intel", 129)], "qsv")).toBe("/dev/dri/renderD129");
    expect(renderNode([gpu("amd", 128), gpu("intel", 129)], "vaapi")).toBe("/dev/dri/renderD129");
    expect(renderNode([gpu("nvidia", 128), gpu("amd", 129)], "vaapi")).toBe("/dev/dri/renderD129");
  });

  it("stays with the first node when that card is not seen", () => {
    expect(renderNode([], "qsv")).toBe("/dev/dri/renderD128");
    expect(renderNode([gpu("nvidia", 128), gpu("amd", 129)], "qsv")).toBe("/dev/dri/renderD128");
  });

  it("works on what sysfs says about two cards", () => {
    const sys = mkdtempSync(join(tmpdir(), "loge-drm-"));
    for (const [node, vendor, device] of [
      ["renderD128", "0x10de", "0x2484"],
      ["renderD129", "0x8086", "0x4692"],
    ] as const) {
      mkdirSync(join(sys, node, "device"), { recursive: true });
      writeFileSync(join(sys, node, "device", "vendor"), `${vendor}\n`);
      writeFileSync(join(sys, node, "device", "device"), `${device}\n`);
    }
    const gpus = scanDrm(sys);
    expect(gpus[1]).toMatchObject({ vendor: "intel", id: "0x4692" });
    expect(renderNode(gpus, "qsv")).toBe("/dev/dri/renderD129");
  });
});

describe("the transcoding step", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ALL = ["h264", "hevc", "mpeg2video", "vc1", "vp8", "vp9", "av1"];
  const DETECTED = ["h264", "hevc", "mpeg2video", "vc1", "vp8", "vp9"];

  function jellyfin(transcode: string, gpus = [gpu("nvidia", 128), gpu("intel", 129)]) {
    const box = {
      id: "server-1",
      gpus,
      transcode,
      encoding: { HardwareAccelerationType: "none", VaapiDevice: "", QsvDevice: "" } as Record<string, unknown>,
      vainfo: { code: 0, output: vainfo(INTEL) } as { code: number; output: string } | Error,
      asked: [] as string[][],
      codecs: () => box.encoding.HardwareDecodingCodecs,
      run: () => transcoding(ctx, box.gpus),
    };
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/System/Info/Public") return Response.json({ Id: box.id });
      if (path !== "/System/Configuration/encoding") return Response.json([]);
      if (!init?.body) return Response.json(box.encoding);
      box.encoding = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    });
    const kept = new Map<string, unknown>();
    const ctx = {
      url: () => "http://jellyfin:8096",
      container: () => "jf",
      docker: {
        exec: async (_id: string, cmd: string[]) => {
          box.asked.push(cmd);
          if (box.vainfo instanceof Error) throw box.vainfo;
          return box.vainfo;
        },
      },
      config: {
        hardware: {
          get transcode() {
            return box.transcode;
          },
        },
        admin: { user: "admin" },
      },
      secrets: { has: () => true, get: () => "key", set: () => {}, servicePassword: () => "pw" },
      store: { get: (k: string) => kept.get(k), set: (k: string, v: unknown) => kept.set(k, v) },
      log: () => {},
    } as unknown as Ctx;
    return box;
  }

  it("switches on what the chosen card decodes, and changes nothing the second time", async () => {
    const box = jellyfin("qsv");
    const detail = `qsv on /dev/dri/renderD129: ${DETECTED.join(", ")}`;
    expect(await box.run()).toEqual({ status: "done", detail });
    expect(box.encoding).toMatchObject({
      HardwareAccelerationType: "qsv",
      VaapiDevice: "/dev/dri/renderD129",
      QsvDevice: "/dev/dri/renderD129",
      HardwareDecodingCodecs: DETECTED,
      EnableDecodingColorDepth10Hevc: true,
    });
    expect(await box.run()).toEqual({ status: "ok", detail });
    expect(box.asked).toEqual([
      ["/usr/lib/jellyfin-ffmpeg/vainfo", "--display", "drm", "--device", "/dev/dri/renderD129"],
    ]);
  });

  it("corrects the full list of an install from before once", async () => {
    const box = jellyfin("qsv");
    box.encoding.HardwareDecodingCodecs = ALL;
    expect((await box.run()).status).toBe("done");
    expect(box.codecs()).toEqual(DETECTED);
  });

  it("leaves the codecs the user changes afterwards, but not the device", async () => {
    const box = jellyfin("qsv");
    await box.run();
    box.encoding.HardwareDecodingCodecs = ["h264"];
    box.encoding.EnableDecodingColorDepth10Hevc = false;
    expect(await box.run()).toEqual({ status: "ok", detail: "qsv on /dev/dri/renderD129: h264" });
    box.encoding.VaapiDevice = "/dev/dri/renderD128";
    expect((await box.run()).status).toBe("done");
    expect(box.encoding).toMatchObject({
      VaapiDevice: "/dev/dri/renderD129",
      HardwareDecodingCodecs: ["h264"],
      EnableDecodingColorDepth10Hevc: false,
    });
  });

  it("asks again for another choice, another card and another Jellyfin", async () => {
    const box = jellyfin("qsv");
    await box.run();
    box.transcode = "vaapi";
    await box.run();
    box.gpus = [gpu("intel", 129, "0x0002")];
    await box.run();
    box.id = "server-2";
    await box.run();
    expect(box.asked).toHaveLength(4);
  });

  it("keeps the full list and says why when the card gives no answer, and asks again next time", async () => {
    const box = jellyfin("vaapi");
    for (const [answer, why] of [
      [
        { code: 1, output: "Trying display: drm\nFailed to open the given device!\n" },
        "Failed to open the given device!",
      ],
      [{ code: 3, output: "" }, "exit code 3"],
      [{ code: 0, output: vainfo([], ["H264Main"]) }, "it names no decoder"],
      [new Error("container is not running"), "container is not running"],
      // cut off half way: what it had said by then is not the whole answer
      [{ code: 139, output: `${lines(["H264Main"], "VAEntrypointVLD")}\nSegmentation fault` }, "Segmentation fault"],
    ] as const) {
      box.vainfo = answer;
      const r = await box.run();
      expect(r.detail).toMatch(/^warning: vaapi on \/dev\/dri\/renderD129: .*every codec is switched on/);
      expect(r.detail).toContain(`(${why})`);
      expect(box.codecs()).toEqual(ALL);
    }
    expect((await box.run()).status).toBe("ok");
    box.vainfo = { code: 0, output: vainfo(INTEL) };
    expect((await box.run()).status).toBe("done");
    expect(box.codecs()).toEqual(DETECTED);
  });

  it("does not name a QSV device when it sees no Intel card", async () => {
    const box = jellyfin("qsv", []);
    box.encoding.QsvDevice = "/dev/dri/renderD130";
    await box.run();
    expect(box.encoding).toMatchObject({ VaapiDevice: "/dev/dri/renderD128", QsvDevice: "/dev/dri/renderD130" });
  });

  it("does not keep the full list of a choice in between", async () => {
    const box = jellyfin("qsv");
    await box.run();
    box.transcode = "nvenc";
    expect(await box.run()).toEqual({ status: "done", detail: "nvenc" });
    expect(box.codecs()).toEqual(ALL);
    box.transcode = "qsv";
    await box.run();
    expect(box.codecs()).toEqual(DETECTED);
  });
});
