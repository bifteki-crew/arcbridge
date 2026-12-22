import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, basename } from "node:path";
import { openMemoryDatabase, type Database } from "../db/connection.js";
import { initializeSchema } from "../db/schema.js";
import { hashContent } from "../indexer/content-hash.js";
import { indexProject } from "../indexer/index.js";
import { DotnetIndexerUnavailableError, hasIndexerProject } from "../indexer/dotnet-indexer.js";

const child = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("node:child_process", async (importActual) => ({
  ...await importActual<typeof import("node:child_process")>(),
  execFileSync: child.run,
}));

// Simulate the installed npm layout, where the global tool is on PATH but
// the monorepo's .csproj is absent. Keep the actual launcher and dispatch.
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      typeof path === "string" && basename(path) === "ArcBridge.DotnetIndexer.csproj"
        ? false : actual.existsSync(path),
    accessSync: (path: Parameters<typeof actual.accessSync>[0], mode?: number) => {
      if (typeof path === "string" && /^arcbridge-dotnet-indexer(?:\..+)?$/i.test(basename(path))) return;
      actual.accessSync(path, mode);
    },
  };
});

const FIXTURE = resolve(__dirname, "fixtures/dotnet-project");

describe("packaged Roslyn launcher failure classification", () => {
  let db: Database;
  let projectRoot: string;

  beforeEach(() => {
    vi.stubEnv("ARCBRIDGE_PREFER_SOURCE", "0");
    child.run.mockReset();
    db = openMemoryDatabase();
    initializeSchema(db);
    projectRoot = mkdtempSync(join(tmpdir(), "arcbridge-launcher-"));
    cpSync(FIXTURE, projectRoot, { recursive: true, filter: src => !/[\\/](bin|obj)([\\/]|$)/.test(src) });
    expect(hasIndexerProject()).toBe(false);
  });

  afterEach(() => {
    db.close();
    rmSync(projectRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const failChild = (fields: object) => {
    child.run.mockImplementation(() => { throw Object.assign(new Error("global tool failed"), fields); });
  };
  const index = () => indexProject(db, { projectRoot, language: "csharp" });

  it.each([
    [150, "You must install or update .NET to run this application."],
    [-2147450730, "You must install or update .NET to run this application."],
    [131, "You must install .NET to run this application."],
  ])("falls back after a recognized host error (%s)", async (status, stderr) => {
    failChild({ status, stderr });
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect((await index()).symbolsIndexed).toBeGreaterThan(0);
    expect(child.run).toHaveBeenCalledWith("arcbridge-dotnet-indexer", expect.any(Array), expect.any(Object));
    expect(warning.mock.calls.map(c => String(c[0])).join("")).toMatch(/falling back to tree-sitter/);
  });

  it.each([
    { status: 1, stderr: "Analysis failed" },
    { status: 150, stderr: "Analysis failed" },
    { status: 1, stderr: "You must install or update .NET to run this application." },
    { code: "ETIMEDOUT", status: null, signal: "SIGTERM" },
  ])("propagates a real or unclassified process failure (%j)", async fields => {
    failChild(fields);
    await expect(index()).rejects.toThrow("global tool failed");
    expect(db.prepare("SELECT COUNT(*) AS n FROM symbols").get()).toEqual({ n: 0 });
  });

  it("falls back for a spawn failure", async () => {
    failChild({ code: "ENOENT", status: null });
    expect((await index()).symbolsIndexed).toBeGreaterThan(0);
  });

  it("explicit Roslyn reports even a recognized host failure", async () => {
    mkdirSync(join(projectRoot, ".arcbridge"), { recursive: true });
    writeFileSync(join(projectRoot, ".arcbridge", "config.yaml"), "indexing:\n  csharp_indexer: roslyn\n");
    failChild({ status: 150, stderr: "You must install or update .NET to run this application." });
    await expect(index()).rejects.toBeInstanceOf(DotnetIndexerUnavailableError);
  });

  // Feed deterministic Roslyn output through the real launcher and DB writer.
  // This fixture lets the warm-index regression run even on machines without .NET.
  const selectRoslynOutput = () => {
    const filePath = "Models/Order.cs";
    const contentHash = hashContent(readFileSync(join(projectRoot, filePath), "utf-8"));
    const symbols = ["FixtureOrder", "FixtureMethod"].map((name, i) => ({
      id: `${filePath}::${name}`, name, qualifiedName: name, kind: "function", filePath,
      startLine: i + 1, endLine: i + 2, startCol: 0, endCol: 1,
      signature: `Semantic ${name}()`, returnType: "FixtureType", docComment: null,
      isExported: true, isAsync: false, contentHash,
    }));
    child.run.mockImplementation((_command: string, args: string[]) => {
      const hashes = JSON.parse(args[args.indexOf("--existing-hashes") + 1]) as Record<string, string>;
      const unchanged = hashes[filePath] === contentHash;
      return JSON.stringify({
        capabilities: ["responseType"], symbols: unchanged ? [] : symbols,
        dependencies: [{ sourceSymbolId: symbols[1].id, targetSymbolId: symbols[0].id, kind: "calls" }],
        routes: [], changedFiles: unchanged ? [] : [filePath], removedFiles: [],
        filesProcessed: unchanged ? 0 : 1, filesSkipped: unchanged ? 1 : 0, durationMs: 1,
      });
    });
  };
  const selectUnavailable = () => failChild({ status: 150, stderr: "You must install or update .NET to run this application." });
  const snapshots = (database: Database) => ({
    symbols: database.prepare("SELECT id, name, signature, return_type, content_hash FROM symbols ORDER BY id").all(),
    dependencies: database.prepare("SELECT * FROM dependencies ORDER BY source_symbol, target_symbol, kind").all(),
    routes: database.prepare("SELECT * FROM routes ORDER BY id").all(),
  });

  it.each([["roslyn", "tree-sitter"], ["tree-sitter", "roslyn"]])(
    "auto transitions %s to %s with unchanged files and matches a fresh database",
    async (before, after) => {
      const select = (backend: string) => backend === "roslyn" ? selectRoslynOutput() : selectUnavailable();
      select(before);
      await index();
      const previous = snapshots(db);
      select(after);
      const result = await index();
      expect(result.filesProcessed).toBeGreaterThan(0);

      const fresh = openMemoryDatabase();
      initializeSchema(fresh);
      try {
        await indexProject(fresh, { projectRoot, language: "csharp" });
        expect(previous).not.toEqual(snapshots(fresh));
        expect(snapshots(db)).toEqual(snapshots(fresh));
      } finally { fresh.close(); }
    },
  );

  it.each([["roslyn", "tree-sitter"], ["tree-sitter", "roslyn"]])(
    "rolls back a failed %s to %s replacement", async (before, after) => {
      const select = (backend: string) => backend === "roslyn" ? selectRoslynOutput() : selectUnavailable();
      select(before);
      await index();
      const previous = snapshots(db);
      select(after);
      db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON symbols BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
      await expect(index()).rejects.toThrow("fixture write failure");
      expect(snapshots(db)).toEqual(previous);
      expect(db.prepare("SELECT value FROM arcbridge_meta WHERE key = 'csharp_backend:main'").get())
        .toEqual({ value: before });
    },
  );

  it("rebuilds legacy rows whose C# backend was not recorded", async () => {
    selectRoslynOutput();
    await index();
    db.prepare("DELETE FROM arcbridge_meta WHERE key = 'csharp_backend:main'").run();
    selectUnavailable();
    expect((await index()).filesProcessed).toBeGreaterThan(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM symbols WHERE name = 'FixtureOrder'").get()).toEqual({ n: 0 });
  });
});
