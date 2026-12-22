import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, basename } from "node:path";
import { openMemoryDatabase, type Database } from "../db/connection.js";
import { initializeSchema } from "../db/schema.js";
import { indexProject, resolveCSharpBackendChoice } from "../indexer/index.js";
import { DotnetIndexerUnavailableError } from "../indexer/dotnet-indexer.js";

const child = vi.hoisted(() => ({ run: vi.fn(), global: false }));

vi.mock("node:child_process", async importActual => ({
  ...await importActual<typeof import("node:child_process")>(),
  execFileSync: child.run,
}));
vi.mock("node:fs", async importActual => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    accessSync: (path: Parameters<typeof actual.accessSync>[0], mode?: number) => {
      if (typeof path === "string" && /^arcbridge-dotnet-indexer(?:\..+)?$/i.test(basename(path))) {
        if (child.global) return;
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      }
      actual.accessSync(path, mode);
    },
  };
});

const FIXTURE = resolve(__dirname, "fixtures/dotnet-project");

describe("Roslyn source SDK eligibility", () => {
  let projectRoot: string;
  let db: Database;

  beforeEach(() => {
    vi.stubEnv("ARCBRIDGE_PREFER_SOURCE", "0");
    child.global = false;
    child.run.mockReset();
    db = openMemoryDatabase();
    initializeSchema(db);
    projectRoot = mkdtempSync(join(tmpdir(), "arcbridge-sdk-"));
    cpSync(FIXTURE, projectRoot, { recursive: true, filter: src => !/[\\/](bin|obj)([\\/]|$)/.test(src) });
  });

  afterEach(() => {
    db.close();
    rmSync(projectRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const unavailable = () => Object.assign(new Error("host unavailable"), {
    status: 150, stderr: "You must install or update .NET to run this application.",
  });
  const noSdk = () => Object.assign(new Error("no SDK"), {
    status: 155, stderr: "  No .NET SDKs were found.",
  });
  const selectSdk = (version: string | null) => {
    child.run.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "arcbridge-dotnet-indexer") throw unavailable();
      if (args[0] === "--version") {
        if (version === null) throw noSdk();
        return version;
      }
      throw new Error("compile or analysis failed");
    });
  };
  const index = () => indexProject(db, { projectRoot, language: "csharp" });

  it.each(["8.0.404", null])("auto selects tree-sitter with source SDK %s", async version => {
    selectSdk(version);
    expect(resolveCSharpBackendChoice(projectRoot)).toEqual({ backend: "tree-sitter", explicit: false });
    expect((await index()).symbolsIndexed).toBeGreaterThan(0);
    expect(child.run).not.toHaveBeenCalledWith("dotnet", expect.arrayContaining(["run"]), expect.anything());
    expect(child.run).toHaveBeenCalledWith("dotnet", ["--version"], expect.objectContaining({ cwd: projectRoot }));
  });
  it.each(["8.0.404", null])("auto falls back after unavailable global tool and source SDK %s", async version => {
    child.global = true;
    selectSdk(version);
    expect((await index()).symbolsIndexed).toBeGreaterThan(0);
    expect(child.run).not.toHaveBeenCalledWith("dotnet", expect.arrayContaining(["run"]), expect.anything());
  });
  it.each(["8.0.404", null])("explicit Roslyn fails loudly with source SDK %s", async version => {
    selectSdk(version);
    mkdirSync(join(projectRoot, ".arcbridge"), { recursive: true });
    writeFileSync(join(projectRoot, ".arcbridge", "config.yaml"), "indexing:\n  csharp_indexer: roslyn\n");
    await expect(index()).rejects.toBeInstanceOf(DotnetIndexerUnavailableError);
  });
  it("propagates actual source build/analysis error with a compatible SDK", async () => {
    selectSdk("10.0.405");
    await expect(index()).rejects.toThrow("compile or analysis failed");
  });
  it("does not mistake an SDK probe timeout for a missing SDK", async () => {
    child.run.mockImplementation(() => { throw Object.assign(new Error("probe timeout"), { code: "ETIMEDOUT", signal: "SIGTERM" }); });
    await expect(index()).rejects.toThrow("probe timeout");
  });
});
