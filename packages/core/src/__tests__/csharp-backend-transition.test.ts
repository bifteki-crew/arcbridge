import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { openMemoryDatabase, type Database } from "../db/connection.js";
import { initializeSchema } from "../db/schema.js";
import { indexProject } from "../indexer/index.js";
import { dotnetReady } from "./helpers/dotnet-ready.js";

const describeIfDotnet = dotnetReady(__dirname) ? describe : describe.skip;
const fixture = resolve(__dirname, "fixtures/dotnet-project");

function snapshot(db: Database) {
  return {
    symbols: db.prepare(`SELECT id, name, qualified_name, kind, file_path, start_line, end_line,
      start_col, end_col, signature, return_type, doc_comment, is_exported, is_async, content_hash
      FROM symbols ORDER BY id`).all(),
    dependencies: db.prepare("SELECT * FROM dependencies ORDER BY source_symbol, target_symbol, kind").all(),
    routes: db.prepare("SELECT * FROM routes ORDER BY id").all(),
  };
}

describeIfDotnet("C# warm index backend changes", () => {
  let projectRoot: string;
  let warm: Database;
  let clean: Database;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "arcbridge-backends-"));
    // Keep restored project assets from the global setup in the copied fixture.
    cpSync(fixture, projectRoot, { recursive: true });
    mkdirSync(join(projectRoot, ".arcbridge"), { recursive: true });
    warm = openMemoryDatabase();
    clean = openMemoryDatabase();
    initializeSchema(warm);
    initializeSchema(clean);
  });

  afterEach(() => {
    warm.close();
    clean.close();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  const run = (db: Database) => indexProject(db, { projectRoot, language: "csharp" });
  const choose = (backend: string) => writeFileSync(join(projectRoot, ".arcbridge", "config.yaml"),
    `indexing:\n  csharp_indexer: ${backend}\n`);

  it.each([
    ["roslyn", "tree-sitter"],
    ["tree-sitter", "roslyn"],
  ])("rebuilds unchanged files when switching %s to %s", async (before, after) => {
    choose(before);
    await run(warm);
    const previous = snapshot(warm);
    expect(previous.symbols.length).toBeGreaterThan(0);

    choose(after);
    const result = await run(warm);
    await run(clean);
    const expected = snapshot(clean);
    // Negative control: these fixture indexes differ, including signature/dependency detail.
    expect(previous).not.toEqual(expected);
    expect(result.filesProcessed).toBeGreaterThan(0);
    expect(snapshot(warm)).toEqual(expected);

    // Repeated same-backend calls retain their hash-skip behavior.
    expect((await run(warm)).filesSkipped).toBeGreaterThan(0);
  }, 120_000);
  it.each([["roslyn", "tree-sitter"], ["tree-sitter", "roslyn"]])("preserves prior %s index when %s replacement fails", async (before, after) => {
    choose(before);
    await run(warm);
    const previous = snapshot(warm);
    // Force a write failure after stale rows have been removed.
    warm.exec("CREATE TRIGGER fail_index BEFORE INSERT ON symbols BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
    choose(after);
    await expect(run(warm)).rejects.toThrow("fixture write failure");
    expect(snapshot(warm)).toEqual(previous);
    expect(warm.prepare("SELECT value FROM arcbridge_meta WHERE key = 'csharp_backend:main'").get())
      .toEqual({ value: before });

    warm.exec("DROP TRIGGER fail_index");
    await run(warm);
    await run(clean);
    expect(snapshot(warm)).toEqual(snapshot(clean));
  }, 120_000);
});
