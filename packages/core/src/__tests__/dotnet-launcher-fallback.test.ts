import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, basename } from "node:path";
import { openMemoryDatabase, type Database } from "../db/connection.js";
import { initializeSchema } from "../db/schema.js";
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
});
