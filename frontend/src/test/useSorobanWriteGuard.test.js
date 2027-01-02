import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

describe("useSorobanWrite in-flight guard (#1266)", () => {
  it("guards execute() with inFlightRef and resets it in finally", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../hooks/useSoroban.js"), "utf8");
    const fnStart = source.indexOf("export function useSorobanWrite");
    expect(fnStart).toBeGreaterThan(-1);
    const slice = source.slice(fnStart);
    expect(slice).toContain("const inFlightRef = useRef(false);");
    expect(slice).toContain("if (inFlightRef.current) return null;");
    expect(slice).toContain("inFlightRef.current = true;");
    expect(slice).toMatch(/finally\s*\{[\s\S]*?inFlightRef\.current\s*=\s*false/);  });
});
