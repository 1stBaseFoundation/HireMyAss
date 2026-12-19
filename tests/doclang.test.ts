import { describe, expect, it } from "vitest";
import { stripDocLang } from "@/lib/extract/ocr";

describe("stripDocLang", () => {
  it("unwraps DocLang element tags into plain lines", () => {
    const doclang =
      '<section_header_level_1><loc_0><loc_1><loc_100><loc_10>Jane Doe</section_header_level_1>\n' +
      '<text><loc_0><loc_12><loc_100><loc_30>Senior Full Stack Developer\n' +
      'Email: jane@example.com</text>\n' +
      '<list_item><loc_0><loc_31><loc_100><loc_40>React, TypeScript, Node.js</list_item>';

    expect(stripDocLang(doclang)).toBe(
      ["Jane Doe", "Senior Full Stack Developer", "Email: jane@example.com", "React, TypeScript, Node.js"].join("\n"),
    );
  });

  it("keeps table cells as readable text", () => {
    const doclang =
      "<otsl><ched>Skill<fcel>Years<nl><fcel>React<fcel>6<nl></otsl>";
    const stripped = stripDocLang(doclang);
    expect(stripped).toContain("Skill");
    expect(stripped).toContain("React");
    expect(stripped).not.toMatch(/<\/?(otsl|ched|fcel|nl)/);
  });

  it("drops page furniture and unknown vendor tokens", () => {
    const doclang =
      "<page_header>CONFIDENTIAL</page_header>\n" +
      "<text>Real content line</text>\n" +
      "<some_unknown_future_tag>";
    const stripped = stripDocLang(doclang);
    expect(stripped).toBe("CONFIDENTIAL\nReal content line");
  });

  it("returns empty string for markup-only output", () => {
    expect(stripDocLang("<doclang></doclang>")).toBe("");
  });

  it("keeps CDATA-wrapped text instead of deleting it as a tag", () => {
    const doclang =
      "<text><![CDATA[Driver's license: ...Yes]]></text>";
    expect(stripDocLang(doclang)).toBe("Driver's license: ...Yes");
  });
});
