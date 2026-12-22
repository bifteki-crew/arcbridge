import { readFileSync } from "node:fs";
import { join, relative, resolve, sep, isAbsolute } from "node:path";
import type { Database } from "../../db/connection.js";
import { transaction } from "../../db/connection.js";
import { globbySync } from "globby";
import type { IndexResult, ExtractedSymbol } from "../types.js";
import type { ExtractedDependency } from "../dependency-extractor.js";
import { hashContent } from "../content-hash.js";
import {
  getExistingHashes,
  csharpBackendMatches,
  recordCsharpBackend,
  removeScopedSymbolsForFiles,
  writeSymbols,
  writeDependencies,
} from "../db-writer.js";
import { ensureCSharpParser, parseCSharp } from "./parser.js";
import { extractCSharpSymbols } from "./symbol-extractor.js";
import {
  extractCSharpDependencies,
  buildCSharpSymbolLookup,
  type SymbolForDeps,
} from "./dependency-extractor.js";
import { extractCSharpRoutes, type CSharpRoute } from "./route-analyzer.js";

export interface CSharpTreeSitterOptions {
  /** Path basis: stored file_paths (and thus symbol IDs) are relative to this. */
  projectRoot: string;
  service?: string;
  /**
   * Directory to scan for sources (a service's subdirectory in a monorepo).
   * Defaults to projectRoot. Stored paths remain projectRoot-relative — e.g.
   * scanning `api/` stores `api/Controllers/X.cs` — so symbol IDs stay unique
   * across services and match repo-relative building-block code_paths.
   */
  scanRoot?: string;
}

/**
 * Index a C# project using tree-sitter (no .NET SDK required).
 * Mirrors the TypeScript indexer flow: discover → hash → parse → extract → write.
 */
export async function indexCSharpTreeSitter(
  db: Database,
  options: CSharpTreeSitterOptions,
): Promise<IndexResult> {
  const start = Date.now();

  // One-time async init of the WASM-based tree-sitter parser
  await ensureCSharpParser();
  const service = options.service ?? "main";
  // Resolve both roots before deriving the prefix — a relative/absolute mix
  // (or embedded "..") would otherwise skew the containment check below.
  const projectRoot = resolve(options.projectRoot);
  const scanRoot = resolve(options.scanRoot ?? projectRoot);
  // Prefix that maps scan-relative paths back to projectRoot-relative ones.
  // A scan root outside projectRoot would produce "../" stored paths, breaking
  // the repo-relative path/ID contract and reading files outside the project.
  const storedPrefix = relative(projectRoot, scanRoot).split(sep).join("/");
  if (storedPrefix.startsWith("..") || isAbsolute(storedPrefix)) {
    throw new Error(
      `scanRoot '${scanRoot}' escapes projectRoot '${projectRoot}' — stored paths must stay project-relative.`,
    );
  }

  // 1. Discover .cs files (skip build artifacts, Unity-managed dirs)
  const ignorePatterns = [
    "**/bin/**", "**/obj/**", "**/node_modules/**", "**/.git/**",
    // Unity root-level directories (anchored to avoid matching nested folders
    // like src/Library/ or src/Packages/ in non-Unity .NET projects)
    "Library/**", "Temp/**", "Logs/**", "UserSettings/**",
    "Packages/**", "ProjectSettings/**",
  ];
  const csFiles = globbySync("**/*.cs", {
    cwd: scanRoot,
    ignore: ignorePatterns,
    absolute: false,
  });

  // 2. Read all files once, hash, and parse — cache for reuse across phases
  const previousHashes = getExistingHashes(db, service, "csharp");
  const sameBackend = csharpBackendMatches(db, service, "tree-sitter");
  const existingHashes = sameBackend ? previousHashes : new Map<string, string>();
  const currentPaths = new Set<string>();
  const fileCache = new Map<string, { content: string; tree: ReturnType<typeof parseCSharp> }>();

  const changedFiles: string[] = [];
  let filesSkipped = 0;

  for (const filePath of csFiles) {
    const scanRelPath = filePath.replace(/\\/g, "/");
    const relPath = storedPrefix ? `${storedPrefix}/${scanRelPath}` : scanRelPath;
    currentPaths.add(relPath);

    const fullPath = join(scanRoot, scanRelPath);
    const content = readFileSync(fullPath, "utf-8");
    const hash = hashContent(content);
    const tree = parseCSharp(content);
    fileCache.set(relPath, { content, tree });

    const existingHash = existingHashes.get(relPath);
    if (existingHash === hash) {
      filesSkipped++;
    } else {
      changedFiles.push(relPath);
    }
  }

  // 3. Find removed files
  const removed: string[] = [];
  for (const existingPath of previousHashes.keys()) {
    if (!currentPaths.has(existingPath)) {
      removed.push(existingPath);
    }
  }

  // 4. Replace this backend scope atomically, recording provenance only on success.
  return transaction(db, () => {
    // Remove stale symbols for changed + removed files (scoped by service + language)
    const filesToClean = [...removed, ...changedFiles];
    removeScopedSymbolsForFiles(db, filesToClean, service, "csharp");

    // 5. Extract symbols from changed files
    const allNewSymbols: ExtractedSymbol[] = [];
    for (const relPath of changedFiles) {
      const cached = fileCache.get(relPath);
      if (!cached) continue;
      const symbols = extractCSharpSymbols(cached.tree, relPath, cached.content);
      allNewSymbols.push(...symbols);
    }

    // 6. Write symbols to DB
    writeSymbols(db, allNewSymbols, service, "csharp");

    // 7. Build symbol lookup from C# symbols in this service
    const allDbSymbols = db
      .prepare("SELECT id, file_path as filePath, name, kind, start_line as startLine, end_line as endLine FROM symbols WHERE service = ? AND language = 'csharp'")
      .all(service) as SymbolForDeps[];

    const symbolLookup = buildCSharpSymbolLookup(allDbSymbols);

    // 8. Extract dependencies from ALL files (cross-file deps need full context)
    const allDeps: ExtractedDependency[] = [];
    for (const [relPath, cached] of fileCache) {
      const fileDeps = extractCSharpDependencies(cached.tree, relPath, allDbSymbols, symbolLookup);
      allDeps.push(...fileDeps);
    }

    // Clear deps for service and re-insert
    db.prepare(
      "DELETE FROM dependencies WHERE source_symbol IN (SELECT id FROM symbols WHERE service = ? AND language = 'csharp')",
    ).run(service);
    writeDependencies(db, allDeps);

    // 9. Extract routes from ALL files
    const allRoutes: CSharpRoute[] = [];
    for (const [relPath, cached] of fileCache) {
      const routes = extractCSharpRoutes(cached.tree, relPath);
      allRoutes.push(...routes);
    }

    // Clean up stale routes before inserting
    db.prepare("DELETE FROM routes WHERE service = ?").run(service);

    if (allRoutes.length > 0) {
      const insertRoute = db.prepare(`
        INSERT OR REPLACE INTO routes (id, route_path, kind, http_methods, has_auth, service, response_type)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      transaction(db, () => {
        for (const route of allRoutes) {
          // Scope route ID by service so different services with the same
          // endpoint don't overwrite each other via INSERT OR REPLACE
          insertRoute.run(
            `${service}::${route.id}`,
            route.routePath,
            route.kind,
            JSON.stringify(route.httpMethods),
            route.hasAuth ? 1 : 0,
            service,
            route.responseType ?? null,
          );
        }
      });

    }

    recordCsharpBackend(db, service, "tree-sitter");
    return {
      symbolsIndexed: allNewSymbols.length,
      dependenciesIndexed: allDeps.length,
      componentsAnalyzed: 0,
      routesAnalyzed: allRoutes.length,
      filesProcessed: changedFiles.length,
      filesSkipped,
      filesRemoved: removed.length,
      durationMs: Date.now() - start,
    };
  });
}
