import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The style guide's controls, enforced. The browser's own dropdown and date
 * picker can't be themed (their popups are chrome, not DOM), so a native one
 * always looks pasted-in against the charcoal/green UI — and new features
 * kept adding them. Use the glass controls instead:
 *
 *   <select>            → components/GlassDropdown.tsx
 *   <input type="date"> → components/DateField.tsx
 */
const ROOTS = ["app", "components"];
const BANNED: Array<{ pattern: RegExp; use: string }> = [
  { pattern: /<select(\s|>|$)/, use: "GlassDropdown (components/GlassDropdown.tsx)" },
  { pattern: /type=["']date["']/, use: "DateField (components/DateField.tsx)" },
];

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsxFiles(path);
    return path.endsWith(".tsx") ? [path] : [];
  });
}

describe("style guide", () => {
  const root = join(__dirname, "..");
  const files = ROOTS.flatMap((r) => tsxFiles(join(root, r)));

  it("finds the components to check", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  for (const { pattern, use } of BANNED) {
    it(`never uses a native control where ${use.split(" ")[0]} exists`, () => {
      const hits: string[] = [];
      for (const file of files) {
        // DateField's own comment names the control it replaces.
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, i) => {
            const code = line.replace(/\/\/.*$|\/\*.*?\*\/|^\s*\*.*$/g, "");
            if (pattern.test(code)) hits.push(`${relative(root, file)}:${i + 1}`);
          });
      }
      expect(hits, `Use ${use} instead:\n${hits.join("\n")}`).toEqual([]);
    });
  }
});
