import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Database } from "../db/connection.js";
import { openMemoryDatabase } from "../db/connection.js";
import { initializeSchema } from "../db/schema.js";

// Simulate the situation the .NET 10 retarget makes likely: the global tool is
// on PATH (so `auto` picks Roslyn) but cannot run, e.g. because the machine
// only has an older .NET runtime. No real dotnet process is started.
const roslyn = vi.hoisted(() => ({ fail: (): never => { throw new Error("unset"); } }));

vi.mock("../indexer/dotnet-indexer.js", async (importActual) => {
  const actual = await importActual<typeof import("../indexer/dotnet-indexer.js")>();
  return {
    ...actual,
    hasGlobalTool: () => true,
    indexDotnetProjectRoslyn: () => roslyn.fail(),
  };
});

const { indexProject, resolveCSharpBackendChoice } = await import("../indexer/index.js");
const { DotnetIndexerUnavailableError } = await import("../indexer/dotnet-indexer.js");

const FIXTURE_DIR = resolve(__dirname, "fixtures/dotnet-project");

describe("C# backend fallback when Roslyn cannot run", () => {
  let db: Database;
  let projectRoot: string;

  beforeEach(() => {
    db = openMemoryDatabase();
    initializeSchema(db);
    projectRoot = mkdtempSync(join(tmpdir(), "arcbridge-csharp-fallback-"));
    cpSync(FIXTURE_DIR, projectRoot, {
      recursive: true,
      filter: (src) => !/[\\/](bin|obj)([\\/]|$)/.test(src),
    });
    roslyn.fail = () => {
      throw new DotnetIndexerUnavailableError(
        "Roslyn C# indexer not available. Global tool was found but failed: " +
          "You must install or update .NET to run this application.",
      );
    };
  });

  afterEach(() => {
    db.close();
    rmSync(projectRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const writeConfig = (backend: string): void => {
    mkdirSync(join(projectRoot, ".arcbridge"), { recursive: true });
    writeFileSync(
      join(projectRoot, ".arcbridge", "config.yaml"),
      `indexing:\n  csharp_indexer: ${backend}\n`,
      "utf-8",
    );
  };

  it("auto: falls back to tree-sitter with a warning instead of indexing nothing", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(resolveCSharpBackendChoice(projectRoot)).toEqual({ backend: "roslyn", explicit: false });

    const result = await indexProject(db, { projectRoot, language: "csharp" });

    expect(result.symbolsIndexed).toBeGreaterThan(0);
    const names = (db.prepare("SELECT name FROM symbols").all() as { name: string }[]).map((r) => r.name);
    expect(names).toContain("Order");
    // The warning names the fallback AND carries the underlying reason
    const logged = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(logged).toMatch(/falling back to tree-sitter: .*install or update \.NET/);
  });

  it("explicit roslyn: the failure is surfaced, not papered over", async () => {
    writeConfig("roslyn");
    expect(resolveCSharpBackendChoice(projectRoot)).toEqual({ backend: "roslyn", explicit: true });

    await expect(indexProject(db, { projectRoot, language: "csharp" })).rejects.toBeInstanceOf(
      DotnetIndexerUnavailableError,
    );
  });

  it("auto: other Roslyn errors (tool ran, output unusable) are not swallowed", async () => {
    roslyn.fail = () => {
      throw new Error("Failed to parse .NET indexer JSON output.");
    };

    await expect(indexProject(db, { projectRoot, language: "csharp" })).rejects.toThrow(
      /Failed to parse \.NET indexer JSON output/,
    );
  });
});
