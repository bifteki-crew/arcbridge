import ts from "typescript";
import { relative, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import type { Database } from "../db/connection.js";
import { transaction } from "../db/connection.js";
import type { ArcBridgeConfig, Service } from "../schemas/config.js";
import type { IndexerOptions, IndexResult, IndexerLanguage } from "./types.js";
import { createTsProgram } from "./program.js";
import { extractSymbols } from "./symbol-extractor.js";
import { extractDependencies, buildSymbolLookup } from "./dependency-extractor.js";
import { analyzeComponents } from "./component-analyzer.js";
import { analyzeRoutes } from "./route-analyzer.js";
import { analyzeApiCalls } from "./api-call-analyzer.js";
import { populateHttpContracts } from "../contracts/populate.js";
import { hashContent } from "./content-hash.js";
import {
  getExistingHashes,
  removeScopedSymbolsForFiles,
  writeSymbols,
  writeDependencies,
} from "./db-writer.js";
import {
  indexDotnetProjectRoslyn,
  findDotnetProject,
  hasIndexerProject,
  hasGlobalTool,
  DotnetIndexerUnavailableError,
} from "./dotnet-indexer.js";
import { logWarn } from "../utils/log.js";
import { indexCSharpTreeSitter } from "./csharp/indexer.js";
import { indexPythonTreeSitter } from "./python/indexer.js";
import { indexGoTreeSitter } from "./go/indexer.js";
import { indexPackageDependencies } from "./package-deps.js";
import { loadConfig } from "../config/loader.js";
import { resolveWithin, toPosixPath } from "../utils/fs.js";

export type ProjectLanguage = "typescript" | "csharp" | "python" | "go" | "auto";
export type CSharpBackend = "roslyn" | "tree-sitter";

/**
 * Detect the project language from files in the project root.
 * Priority: Unity (C#) → tsconfig.json (TS) → .csproj/.sln (C#) → go.mod (Go)
 * → pyproject.toml/requirements.txt/setup.py (Python) → package.json (TS) → default TS.
 * Unity check comes first because Unity auto-generates .sln files.
 * package.json without tsconfig is checked last to avoid misdetecting
 * Go/Python projects that have ancillary Node.js tooling.
 */
export function detectProjectLanguage(projectRoot: string): "typescript" | "csharp" | "python" | "go" {
  // Unity projects are always C# (check before TypeScript — Unity has no tsconfig/package.json)
  if (
    existsSync(join(projectRoot, "ProjectSettings")) &&
    existsSync(join(projectRoot, "Assets"))
  ) {
    return "csharp";
  }

  // TypeScript: tsconfig.json is a strong, unambiguous signal
  if (existsSync(join(projectRoot, "tsconfig.json"))) return "typescript";

  // .NET signals
  if (findDotnetProject(projectRoot)) return "csharp";

  // Go signals
  if (existsSync(join(projectRoot, "go.mod"))) return "go";

  // Python signals
  if (
    existsSync(join(projectRoot, "pyproject.toml")) ||
    existsSync(join(projectRoot, "requirements.txt")) ||
    existsSync(join(projectRoot, "setup.py"))
  ) {
    return "python";
  }

  // package.json without tsconfig — could be a JS project or tooling-only;
  // check after Go/Python so a Go/Python project with ancillary package.json
  // isn't misdetected as TypeScript
  if (existsSync(join(projectRoot, "package.json"))) return "typescript";

  // Default to TypeScript (existing behavior)
  return "typescript";
}

/**
 * Index a project, auto-detecting the language unless explicitly specified.
 * Dispatches to the TypeScript, C# (Roslyn or tree-sitter), Python, or Go indexer.
 */
export async function indexProject(
  db: Database,
  options: IndexerOptions,
): Promise<IndexResult> {
  const language = options.language ?? "auto";
  const resolvedLanguage = language === "auto"
    ? detectProjectLanguage(options.projectRoot)
    : language;

  // Index package dependencies (npm/NuGet) regardless of language, from this
  // service's manifest directory (defaults to projectRoot)
  indexPackageDependencies(db, options.manifestDir ?? options.projectRoot, options.service ?? "main");

  if (resolvedLanguage === "csharp") {
    const { backend, explicit } = resolveCSharpBackendChoice(options.projectRoot);
    if (backend === "roslyn") {
      try {
        return indexDotnetProjectRoslyn(db, {
          projectRoot: options.projectRoot,
          service: options.service,
          scanRoot: options.scanRoot,
        });
      } catch (err) {
        // `auto` picked Roslyn only because the tool is on PATH; if it cannot
        // run (typically: its .NET runtime is missing), degrade to tree-sitter
        // rather than index nothing. An explicit `roslyn` setting still fails.
        if (explicit || !(err instanceof DotnetIndexerUnavailableError)) throw err;
        logWarn("Roslyn C# indexer could not run; falling back to tree-sitter", err);
      }
    }
    return await indexCSharpTreeSitter(db, {
      projectRoot: options.projectRoot,
      service: options.service,
      scanRoot: options.scanRoot,
    });
  }

  if (resolvedLanguage === "python") {
    return await indexPythonTreeSitter(db, {
      projectRoot: options.projectRoot,
      service: options.service,
      scanRoot: options.scanRoot,
    });
  }

  if (resolvedLanguage === "go") {
    return await indexGoTreeSitter(db, {
      projectRoot: options.projectRoot,
      service: options.service,
      scanRoot: options.scanRoot,
    });
  }

  // Resolve tsconfig once — used for both the skip check and indexing itself,
  // avoiding a redundant filesystem walk in createTsProgram.
  const resolvedTsconfigPath =
    options.tsconfigPath ??
    ts.findConfigFile(options.projectRoot, ts.sys.fileExists, "tsconfig.json");

  if (!resolvedTsconfigPath) {
    return {
      symbolsIndexed: 0,
      dependenciesIndexed: 0,
      componentsAnalyzed: 0,
      routesAnalyzed: 0,
      filesProcessed: 0,
      filesSkipped: 0,
      filesRemoved: 0,
      durationMs: 0,
      skippedReason: "no tsconfig.json found",
    };
  }

  return indexTypeScriptProject(db, {
    ...options,
    tsconfigPath: resolvedTsconfigPath,
  });
}

/** Per-service result, tagging an IndexResult with the service it came from. */
export interface ServiceIndexResult extends IndexResult {
  service: string;
}

export interface ConfiguredIndexResult {
  total: IndexResult;
  services: ServiceIndexResult[];
  warnings: string[];
}

const SERVICE_TYPE_LANGUAGE: Record<Service["type"], IndexerLanguage> = {
  nextjs: "typescript",
  react: "typescript",
  angular: "typescript",
  fastify: "typescript",
  express: "typescript",
  hono: "typescript",
  dotnet: "csharp",
  unity: "csharp",
  python: "python",
  go: "go",
};

function emptyResult(): IndexResult {
  return {
    symbolsIndexed: 0,
    dependenciesIndexed: 0,
    componentsAnalyzed: 0,
    routesAnalyzed: 0,
    filesProcessed: 0,
    filesSkipped: 0,
    filesRemoved: 0,
    durationMs: 0,
  };
}

function addResults(a: IndexResult, b: IndexResult): IndexResult {
  return {
    symbolsIndexed: a.symbolsIndexed + b.symbolsIndexed,
    dependenciesIndexed: a.dependenciesIndexed + b.dependenciesIndexed,
    componentsAnalyzed: a.componentsAnalyzed + b.componentsAnalyzed,
    routesAnalyzed: a.routesAnalyzed + b.routesAnalyzed,
    filesProcessed: a.filesProcessed + b.filesProcessed,
    filesSkipped: a.filesSkipped + b.filesSkipped,
    filesRemoved: a.filesRemoved + b.filesRemoved,
    durationMs: a.durationMs + b.durationMs,
  };
}

/**
 * Index a project according to its config. When `config.services` lists
 * services, each is indexed as its own unit (its own tsconfig, under its own
 * `service` name) and merged into the shared database — this is how monorepos
 * with per-package tsconfigs get indexed. With no services configured, falls
 * back to a single root-level index (`service = "main"`).
 *
 * v1 indexes TypeScript services per-tsconfig; non-TypeScript services (C#,
 * Unity) in a monorepo layout are reported as skipped warnings, since their
 * indexers key off a discovery root rather than a config file.
 */
export async function indexConfiguredProject(
  db: Database,
  projectRoot: string,
  config: Pick<ArcBridgeConfig, "services">,
): Promise<ConfiguredIndexResult> {
  const services = config.services ?? [];

  // No services configured — single root index (backward compatible)
  if (services.length === 0) {
    const result = await indexProject(db, { projectRoot });
    populateHttpContracts(db);
    return {
      total: result,
      services: [{ ...result, service: "main" }],
      warnings: [],
    };
  }

  const results: ServiceIndexResult[] = [];
  const warnings: string[] = [];

  for (const svc of services) {
    const language = SERVICE_TYPE_LANGUAGE[svc.type];

    // svc.path / svc.tsconfig are user-authored config — contain them within
    // the project. tsconfig is resolved relative to the service path.
    let serviceDir: string;
    try {
      serviceDir = resolveWithin(projectRoot, svc.path);
    } catch {
      warnings.push(
        `Service '${svc.name}': path '${svc.path}' escapes the project root — skipped.`,
      );
      results.push({ ...emptyResult(), service: svc.name, skippedReason: "path escapes project root" });
      continue;
    }

    if (language === "typescript") {
      let tsconfigPath: string;
      try {
        tsconfigPath = resolveWithin(projectRoot, svc.path, svc.tsconfig ?? "tsconfig.json");
      } catch {
        warnings.push(
          `Service '${svc.name}': tsconfig path escapes the project root — skipped.`,
        );
        results.push({ ...emptyResult(), service: svc.name, skippedReason: "path escapes project root" });
        continue;
      }
      if (!existsSync(tsconfigPath)) {
        warnings.push(`Service '${svc.name}': tsconfig not found at ${tsconfigPath} — skipped.`);
        results.push({ ...emptyResult(), service: svc.name, skippedReason: "tsconfig not found" });
        continue;
      }

      const result = await indexProject(db, {
        projectRoot,
        tsconfigPath,
        service: svc.name,
        language: "typescript",
        // Scan this package's own manifest, not the repo root's
        manifestDir: serviceDir,
        // Sources come from tsconfig, but convention-based analysis (Next.js
        // app/ routes, middleware) has to look inside the service directory.
        scanRoot: serviceDir,
      });
      results.push({ ...result, service: svc.name });
      continue;
    }

    // C#/Python/Go services: scan the service directory; stored paths (and
    // symbol IDs) stay projectRoot-relative via scanRoot, so multiple services
    // can't collide and drift's repo-relative code_paths match.
    try {
      const result = await indexProject(db, {
        projectRoot,
        service: svc.name,
        language,
        manifestDir: serviceDir,
        scanRoot: serviceDir,
      });
      results.push({ ...result, service: svc.name });
    } catch (err) {
      // A broken service (e.g. missing .sln) shouldn't abort the other services
      warnings.push(
        `Service '${svc.name}' (${svc.type}): indexing failed — ${err instanceof Error ? err.message : String(err)}`,
      );
      results.push({ ...emptyResult(), service: svc.name, skippedReason: "indexing failed" });
    }
  }

  const total = results.reduce<IndexResult>((acc, r) => addResults(acc, r), emptyResult());

  // Drop index-derived rows for any service that wasn't freshly indexed this
  // run — removed/renamed from config, OR still configured but skipped/failed
  // (missing tsconfig, path escaped, indexing threw). Either way its stored
  // rows are now stale and would skew contracts/drift, and the DB is a derived
  // cache that a later successful run repopulates.
  const indexedServices = results
    .filter((r) => !r.skippedReason)
    .map((r) => r.service);
  pruneStaleServices(db, indexedServices);

  // Derive endpoint contracts now that all services' routes + api_calls are in
  populateHttpContracts(db);

  return { total, services: results, warnings };
}

/**
 * Delete index-derived rows whose `service` is not in the current config.
 * building_blocks are doc-derived (refreshFromDocs owns them) and are left
 * untouched. Deletes in FK-safe order (PRAGMA foreign_keys = ON): rows
 * referencing a pruned symbol — dependencies (source OR target, since a kept
 * service's edge can point at a pruned service's symbol) and components — go
 * before the symbols themselves.
 */
function pruneStaleServices(db: Database, keep: string[]): void {
  // `NOT IN ()` is invalid SQL, so with nothing kept (every service
  // skipped/failed) every index-derived row is stale → match all.
  const notIn = keep.length > 0
    ? `service NOT IN (${keep.map(() => "?").join(", ")})`
    : "1 = 1";
  const params = keep.length > 0 ? keep : [];
  const prunedSymbols = `SELECT id FROM symbols WHERE ${notIn}`;
  transaction(db, () => {
    db.prepare(
      `DELETE FROM dependencies WHERE source_symbol IN (${prunedSymbols}) OR target_symbol IN (${prunedSymbols})`,
    ).run(...params, ...params);
    db.prepare(`DELETE FROM components WHERE symbol_id IN (${prunedSymbols})`).run(...params);
    for (const table of ["symbols", "routes", "api_calls", "package_dependencies"]) {
      db.prepare(`DELETE FROM ${table} WHERE ${notIn}`).run(...params);
    }
  });
}

/**
 * Resolve which C# indexer backend to use.
 * 1. Check config for explicit `indexing.csharp_indexer` setting
 * 2. If "auto": global tool on PATH → Roslyn, else dotnet CLI + monorepo project → Roslyn, else tree-sitter
 */
export function resolveCSharpBackend(projectRoot: string): CSharpBackend {
  return resolveCSharpBackendChoice(projectRoot).backend;
}

/** Like {@link resolveCSharpBackend}, also reporting whether config chose it explicitly. */
export function resolveCSharpBackendChoice(
  projectRoot: string,
): { backend: CSharpBackend; explicit: boolean } {
  // Use the existing config loader for validated config access
  const { config, error } = loadConfig(projectRoot);
  let setting = config?.indexing?.csharp_indexer;

  // If full config validation failed but the file exists, try to extract
  // just the csharp_indexer setting from raw YAML so an unrelated config
  // error doesn't silently override the user's explicit backend choice
  if (!setting && error) {
    try {
      const raw = readFileSync(join(projectRoot, ".arcbridge", "config.yaml"), "utf-8");
      const parsed = YAML.parse(raw);
      const rawSetting = parsed?.indexing?.csharp_indexer;
      if (rawSetting === "roslyn" || rawSetting === "tree-sitter") {
        setting = rawSetting;
      }
    } catch {
      // Ignore — proceed with auto
    }
  }

  if (setting === "roslyn" || setting === "tree-sitter") {
    return { backend: setting, explicit: true };
  }

  // Auto: prefer global tool, then monorepo source + dotnet CLI, else tree-sitter
  if (hasGlobalTool()) {
    return { backend: "roslyn", explicit: false };
  }

  // Global tool not found — check if dotnet CLI + monorepo indexer project are available
  if (hasIndexerProject()) {
    try {
      execFileSync("dotnet", ["--version"], {
        encoding: "utf-8",
        timeout: 5000,
      });
      return { backend: "roslyn", explicit: false };
    } catch {
      // .NET SDK not available
    }
  }

  return { backend: "tree-sitter", explicit: false };
}

function indexTypeScriptProject(
  db: Database,
  options: IndexerOptions,
): IndexResult {
  const start = Date.now();
  const service = options.service ?? "main";

  // 1. Create TS program
  const { checker, sourceFiles, projectRoot } = createTsProgram(options);

  // 2. Compute file hashes and compare with existing
  const existingHashes = getExistingHashes(db, service, "typescript");

  const changed: Array<{
    sourceFile: (typeof sourceFiles)[number];
    relativePath: string;
    hash: string;
  }> = [];
  const currentPaths = new Set<string>();
  let filesSkipped = 0;

  for (const sf of sourceFiles) {
    const relPath = toPosixPath(relative(projectRoot, sf.fileName));
    currentPaths.add(relPath);

    const hash = hashContent(sf.getFullText());
    const existingHash = existingHashes.get(relPath);

    if (existingHash === hash) {
      filesSkipped++;
    } else {
      changed.push({ sourceFile: sf, relativePath: relPath, hash });
    }
  }

  // 3. Find removed files (in DB but no longer in program)
  const removed: string[] = [];
  for (const existingPath of existingHashes.keys()) {
    if (!currentPaths.has(existingPath)) {
      removed.push(existingPath);
    }
  }

  // 4. Remove stale symbols for changed + removed files (scoped by service + language)
  const filesToClean = [
    ...removed,
    ...changed.map((f) => f.relativePath),
  ];
  removeScopedSymbolsForFiles(db, filesToClean, service, "typescript");

  // 5. Extract symbols from changed files
  const allSymbols = changed.flatMap((f) =>
    extractSymbols(f.sourceFile, checker, f.relativePath, f.hash),
  );

  // 6. Write symbols to DB
  writeSymbols(db, allSymbols, service, "typescript");

  // 7. Extract dependencies across ALL source files
  //    (dependencies can cross file boundaries, so we need all symbols for lookup)
  const allDbSymbols = db
    .prepare("SELECT id, file_path as filePath, name FROM symbols WHERE service = ? AND language = 'typescript'")
    .all(service) as Array<{ id: string; filePath: string; name: string }>;

  const lookup = buildSymbolLookup(allDbSymbols);

  // Clear existing dependencies for changed files (already done in removeScopedSymbolsForFiles)
  // Now extract fresh dependencies from all source files
  const allDeps = sourceFiles.flatMap((sf) => {
    const relPath = toPosixPath(relative(projectRoot, sf.fileName));
    return extractDependencies(sf, checker, relPath, projectRoot, lookup);
  });

  // Clear all deps and re-insert (simpler than incremental for cross-file edges)
  db.prepare("DELETE FROM dependencies WHERE source_symbol IN (SELECT id FROM symbols WHERE service = ? AND language = 'typescript')").run(service);
  writeDependencies(db, allDeps);

  // 8. Analyze components — React (JSX) and Angular (@Component) detection
  // Client-only frameworks have no server component concept — all components are client
  const CLIENT_ONLY_TEMPLATES = new Set(["react-vite", "angular-app"]);
  const projectType = (
    db.prepare("SELECT value FROM arcbridge_meta WHERE key = 'project_type'").get() as { value: string } | undefined
  )?.value;
  const allClient = projectType ? CLIENT_ONLY_TEMPLATES.has(projectType) : false;
  const componentsAnalyzed = analyzeComponents(sourceFiles, checker, projectRoot, db, allClient, service);

  // 9. Analyze Next.js routes (populates routes table). Routes are discovered by
  // directory convention rather than from tsconfig, so this needs the service's
  // OWN root: a Next app at frontend/app/ is invisible when scanning the repo
  // root. Stored route IDs stay projectRoot-relative for cross-service
  // uniqueness, matching how symbol IDs work.
  const routesAnalyzed = analyzeRoutes(
    options.scanRoot ?? projectRoot,
    db,
    service,
    projectRoot,
  );

  // 10. Detect outbound fetch/axios call sites — the consumer half of
  // endpoint contracts (compared against `routes` by drift detection)
  analyzeApiCalls(sourceFiles, projectRoot, db, service);

  return {
    symbolsIndexed: allSymbols.length,
    dependenciesIndexed: allDeps.length,
    componentsAnalyzed,
    routesAnalyzed,
    filesProcessed: changed.length,
    filesSkipped,
    filesRemoved: removed.length,
    durationMs: Date.now() - start,
  };
}

export type { IndexerOptions, IndexResult, ExtractedSymbol, SymbolKind, IndexerLanguage } from "./types.js";
export { discoverDotnetServices, type DotnetProjectInfo } from "./dotnet-indexer.js";
export { indexPackageDependencies } from "./package-deps.js";
