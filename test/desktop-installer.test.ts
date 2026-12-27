// What the Windows installer says and asks (scripts/desktop/files/windows/installer.nsi). NSIS runs on Windows only, so this
// reads the script: every text in both languages, and no answer that deletes somebody's data by accident.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const nsi = readFileSync(new URL("../scripts/desktop/files/windows/installer.nsi", import.meta.url), "utf8");
const lines = nsi.split(/\r?\n/).map((l) => l.trim());

it("has every text in English and in German", () => {
  const texts = new Map<string, Map<string, string>>();
  for (const l of lines) {
    const [, name, language, text] = l.match(/^LangString (\w+) \$\{LANG_(\w+)\} "(.*)"$/) ?? [];
    if (name && language && text) texts.set(name, (texts.get(name) ?? new Map()).set(language, text));
  }
  expect(texts.size).toBe(lines.filter((l) => l.startsWith("LangString ")).length / 2);
  for (const [name, by] of texts) {
    expect([...by.keys()].sort(), name).toEqual(["ENGLISH", "GERMAN"]);
    // the same folders in both
    const folders = (t = "") => t.match(/\$LOCALAPPDATA\\\w+/g) ?? [];
    expect(folders(by.get("GERMAN")), name).toEqual(folders(by.get("ENGLISH")));
  }
  // nothing is asked or said past the table
  for (const l of lines.filter((l) => l.startsWith("MessageBox")))
    expect(texts.has(l.match(/"\$\((\w+)\)"/)?.[1] ?? ""), l).toBe(true);
  for (const [, used] of nsi.matchAll(/(?<!\$)\$\((\w+)\)/g)) expect(texts.has(used ?? ""), used).toBe(true);
});

it("keeps the data unless somebody picks Yes: Enter, Escape and a silent uninstall leave it", () => {
  const deletes = lines.flatMap((l, i) => (/^RMDir \/r "\$LOCALAPPDATA\\Loge"/.test(l) ? [i] : []));
  expect(deletes).toHaveLength(1);
  const asks = lines.findIndex((l) => l.includes("$(DeleteData)") && l.startsWith("MessageBox"));
  const ask = lines[asks] ?? "";
  expect(ask).toContain("MB_YESNO");
  expect(ask).toContain("MB_DEFBUTTON2");
  expect(ask).toMatch(/\/SD IDNO IDYES delete$/);
  // only the jump of "Yes" leads to the line that deletes
  const label = lines.indexOf("delete:");
  expect(deletes[0]).toBe(label + 1);
  expect(lines[label - 1]).toBe("Goto done");
  expect(label).toBeGreaterThan(asks);
  expect(lines.filter((l) => /\bdelete$/.test(l))).toEqual([ask]);
});
