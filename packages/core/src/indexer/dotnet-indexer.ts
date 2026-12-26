import { execFileSync } from "node:child_process";
import { resolve, join, dirname, relative, basename, extname, sep, isAbsolute } from "node:path";
import { readdirSync, readFileSync, existsSync, accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Database } from "../db/connection.js";
import { transaction } from "../db/connection.js";
import { logWarn } from "../utils/log.js";
import { unwrapToTypeName } from "../contracts/types.js";
import type { IndexResult, ExtractedSymbol } from "./types.js";
import type { ExtractedDependency } from "./dependency-extractor.js";
import {
  getExistingHashes,
  csharpBackendMatches,
  recordCsharpBackend,
  removeScopedSymbolsForFiles,
  writeSymbols,
  writeDependencies,
} from "./db-writer.js";

export interface DotnetIndexerOptions {
  /** Path basis: stored file_paths (and thus symbol IDs) are relative to this. */
  projectRoot: string;
  service?: string;
  /** Explicit path to .csproj, .sln or .slnx. If omitted, auto-detected from scanRoot/projectRoot. */
  csprojPath?: string;
  /**
   * Directory to look for the .sln/.csproj in (a service's subdirectory in a
   * monorepo). Defaults to projectRoot. The Roslyn tool always emits paths
   * relative to the solution dir; they are re-based onto projectRoot here so
   * symbol IDs stay unique across services and match repo-relative
   * building-block code_paths.
   */
  scanRoot?: string;
}

/** JSON shape emitted by the .NET console app */
interface DotnetIndexerOutput {
  /**
   * Extraction features this tool build supports. Absent on versions predating
   * the field, which is exactly the signal we need: the .NET tool versions
   * independently of this package, so "no response types" must be
   * distinguishable from "tool too old to emit them".
   */
  capabilities?: string[];
  symbols: Array<{
    id: string;
    name: string;
    qualifiedName: string;
    kind: string;
    filePath: string;
    startLine: number;
    endLine: number;
    startCol: number;
    endCol: number;
    signature: string | null;
    returnType: string | null;
    docComment: string | null;
    isExported: boolean;
    isAsync: boolean;
    contentHash: string;
    projectName?: string;
  }>;
  dependencies: Array<{
    sourceSymbolId: string;
    targetSymbolId: string;
    kind: string;
  }>;
  routes: Array<{
    id: string;
    routePath: string;
    kind: string;
    httpMethods: string[];
    hasAuth: boolean;
    handlerSymbolId?: string;
    /**
     * Response DTO with simple names and generics intact, e.g.
     * "Task<ActionResult<UserDto>>" — unwrapped here rather than in C# so both
     * backends share one unwrap table. Absent from older tool versions, which
     * simply leaves response_type null (field-level checks stay silent).
     */
    responseType?: string | null;
  }>;
  changedFiles: string[];
  removedFiles: string[];
  filesProcessed: number;
  filesSkipped: number;
  durationMs: number;
}

/** True for a solution file in either format: classic `.sln` or XML `.slnx`. */
export function isSolutionFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".sln") || lower.endsWith(".slnx");
}

/** Solution name without its extension (`Shop.slnx` → `Shop`). */
export function solutionName(fileName: string): string {
  return basename(fileName).replace(/\.slnx?$/i, "");
}

/**
 * Pick the solution file among directory entries, or null.
 * `.slnx` is the .NET 10 SDK's default (`dotnet new sln`). If both formats are
 * present (e.g. mid `dotnet sln migrate`), `.sln` wins so existing setups keep
 * indexing exactly what they did; `dotnet build` itself refuses that layout.
 */
export function pickSolutionFile(entries: readonly string[]): string | null {
  return (
    entries.find((e) => e.toLowerCase().endsWith(".sln")) ??
    entries.find((e) => e.toLowerCase().endsWith(".slnx")) ??
    null
  );
}

const warnedBothFormats = new Set<string>();

/**
 * `dotnet sln migrate` writes the .slnx but leaves the .sln behind. If the user
 * then edits only the .slnx, we would keep reading the stale .sln, so say so
 * (once per directory per process: discovery runs several times per command).
 */
function warnIfBothSolutionFormats(projectRoot: string, entries: readonly string[], chosen: string): void {
  if (!chosen.toLowerCase().endsWith(".sln")) return;
  const slnx = entries.find((e) => e.toLowerCase().endsWith(".slnx"));
  if (!slnx || warnedBothFormats.has(projectRoot)) return;
  warnedBothFormats.add(projectRoot);
  logWarn(
    `Both ${chosen} and ${slnx} found in ${projectRoot}; using ${chosen}. ` +
      `If you migrated to .slnx, delete ${chosen} so ArcBridge reads the solution you maintain`,
  );
}

/**
 * Find a solution (.sln/.slnx) or .csproj in the project root.
 * Prefers a solution if present, falls back to .csproj.
 */
export function findDotnetProject(projectRoot: string): string | null {
  try {
    const entries = readdirSync(projectRoot);
    const solution = pickSolutionFile(entries);
    if (solution) {
      warnIfBothSolutionFormats(projectRoot, entries, solution);
      return join(projectRoot, solution);
    }
    const csproj = entries.find((e) => e.endsWith(".csproj"));
    if (csproj) return join(projectRoot, csproj);
    return null;
  } catch (err) {
    logWarn(`Could not scan ${projectRoot} for .sln/.slnx/.csproj`, err);
    return null;
  }
}

/** Represents a .NET project discovered in a solution. */
export interface DotnetProjectInfo {
  /** Project name (without .csproj extension) */
  name: string;
  /** Relative path from solution root to .csproj directory */
  path: string;
  /** Full path to the .csproj file */
  csprojPath: string;
  /** Whether this is a test project (name contains Test/Tests) */
  isTestProject: boolean;
}

/** A project reference read from a solution file, before resolving it on disk. */
interface SolutionEntry {
  name: string;
  /** Path to the .csproj relative to the solution directory, forward slashes. */
  relativePath: string;
}

/** Classic .sln: `Project("{type}") = "Name", "Path\To\Project.csproj", "{guid}"`. */
function readSlnEntries(content: string): SolutionEntry[] {
  const entries: SolutionEntry[] = [];
  const projectPattern = /Project\("\{[^}]+\}"\)\s*=\s*"([^"]+)",\s*"([^"]+\.csproj)"/g;
  let match: RegExpExecArray | null;
  while ((match = projectPattern.exec(content)) !== null) {
    entries.push({ name: match[1], relativePath: match[2].replace(/\\/g, "/") });
  }
  return entries;
}

const XML_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
};

function decodeXmlAttribute(value: string): string {
  return value.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi, (whole, name?: string, dec?: string, hex?: string) => {
    if (name) return XML_ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Value of attribute `name` in a tag's attribute text, decoded; undefined if absent. */
function readXmlAttribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return match ? decodeXmlAttribute(match[1] ?? match[2] ?? "") : undefined;
}

/**
 * XML .slnx: `<Project Path="src/Api/Api.csproj" />`, optionally nested in
 * `<Folder>` elements and carrying other attributes (Type, Id, DisplayName)
 * in any order. A project's name is its optional `DisplayName`, else its file
 * name. Note `dotnet sln migrate` (SDK 10.0.2xx) drops a .sln display name
 * that differs from the file name, so a migrated project may be renamed.
 * Only .csproj entries are returned, matching .sln.
 */
function readSlnxEntries(content: string): SolutionEntry[] {
  const entries: SolutionEntry[] = [];
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, "");
  const tagPattern = /<Project\b([^>]*)>/g;
  let tag: RegExpExecArray | null;
  while ((tag = tagPattern.exec(withoutComments)) !== null) {
    const path = readXmlAttribute(tag[1], "Path");
    if (path === undefined) continue;
    const relativePath = path.replace(/\\/g, "/");
    if (!relativePath.toLowerCase().endsWith(".csproj")) continue;
    const displayName = readXmlAttribute(tag[1], "DisplayName")?.trim();
    entries.push({ name: displayName || basename(relativePath, extname(relativePath)), relativePath });
  }
  return entries;
}

/**
 * Parse a solution file (.sln or .slnx) to discover all .csproj projects.
 * Returns project info for every project that exists on disk; test projects
 * are flagged, not dropped.
 */
export function parseSolutionProjects(slnPath: string): DotnetProjectInfo[] {
  const content = readFileSync(slnPath, "utf-8");
  const slnDir = dirname(slnPath);
  const projects: DotnetProjectInfo[] = [];
  const entries = slnPath.toLowerCase().endsWith(".slnx")
    ? readSlnxEntries(content)
    : readSlnEntries(content);

  for (const { name, relativePath } of entries) {
    const fullCsprojPath = resolve(join(slnDir, relativePath));

    if (!existsSync(fullCsprojPath)) continue;

    const projectDir = relative(slnDir, dirname(fullCsprojPath)).replace(/\\/g, "/") || ".";
    // Match .NET test project naming conventions: MyApp.Tests, MyApp.UnitTests, etc.
    // But NOT names that merely start with "Test" like TestApi
    const isTestProject = /[.\x2d]tests?$/i.test(name) ||
      /[.\x2d](unit|integration|functional|e2e)tests?$/i.test(name);

    projects.push({
      name,
      path: projectDir,
      csprojPath: fullCsprojPath,
      isTestProject,
    });
  }

  return projects;
}

/**
 * Discover services from a .NET solution.
 * Returns service configs for non-test projects.
 * Test projects are excluded since they don't represent deployable services.
 */
export function discoverDotnetServices(projectRoot: string): DotnetProjectInfo[] {
  const slnPath = findDotnetProject(projectRoot);
  if (!slnPath || !isSolutionFile(slnPath)) {
    // Single .csproj — return one project
    const csproj = slnPath;
    if (!csproj) return [];
    const name = basename(csproj, ".csproj");
    return [{
      name,
      path: ".",
      csprojPath: csproj,
      isTestProject: /[.\x2d]tests?$/i.test(name) ||
        /[.\x2d](unit|integration|functional|e2e)tests?$/i.test(name),
    }];
  }

  return parseSolutionProjects(slnPath);
}

/**
 * Check if the arcbridge-dotnet-indexer global tool is available on PATH.
 * Searches PATH directories directly (no dependency on which/where, works
 * in minimal containers where those may be missing).
 */
export function hasGlobalTool(): boolean {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(process.platform === "win32" ? ";" : ":");
  const name = "arcbridge-dotnet-indexer";
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];

  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of extensions) {
      try {
        accessSync(join(dir, `${name}${ext}`), constants.X_OK);
        return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

/**
 * Resolve the path to the .NET indexer project (monorepo source fallback).
 * Looks relative to this package (core) up to the monorepo root.
 * Returns null if not found (e.g., running from installed npm package).
 */
function resolveIndexerProject(): string | null {
  const currentDir = dirname(fileURLToPath(import.meta.url));

  const candidates = [
    resolve(currentDir, "../../../../dotnet-indexer/ArcBridge.DotnetIndexer.csproj"),
    resolve(currentDir, "../../../dotnet-indexer/ArcBridge.DotnetIndexer.csproj"),
    resolve(currentDir, "../../dotnet-indexer/ArcBridge.DotnetIndexer.csproj"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  return null;
}

/**
 * Check if the monorepo indexer project is available (for development/source fallback).
 */
export function hasIndexerProject(): boolean {
  return resolveIndexerProject() !== null;
}

const EXEC_OPTIONS = {
  encoding: "utf-8" as const,
  maxBuffer: 50 * 1024 * 1024, // 50MB for large projects
  timeout: 300_000, // 5 minutes
};

/**
 * Only treat a known startup failure as unavailability. execFileSync also
 * throws for a managed application's non-zero exit, timeout, and signals.
 * The .NET host returns 0x80008096 (framework missing) or 0x80008083 (host
 * library missing); POSIX exit statuses retain only the low byte. Require
 * the corresponding host diagnostic as well, since managed code can return
 * the same status. See dotnet/runtime docs/design/features/host-error-codes.md.
 */
function globalToolUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code, status, signal, stderr } = err as Error & {
    code?: string;
    status?: number | null;
    signal?: string | null;
    stderr?: string | Buffer;
  };
  if (signal) return false;
  if (status == null && (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC")) return true;
  if (typeof status !== "number") return false;

  const diagnostic = stderr?.toString() ?? "";
  const frameworkMissing = status === 150 || (status >>> 0) === 0x80008096;
  const hostMissing = status === 131 || (status >>> 0) === 0x80008083;
  return (frameworkMissing && /^You must install or update \.NET to run this application\./m.test(diagnostic)) ||
    (hostMissing && /^You must install \.NET to run this application\./m.test(diagnostic));
}

/**
 * The Roslyn indexer could not be started: the global tool is missing or
 * unavailable (e.g. its .NET runtime is not installed), and there is no monorepo
 * source to fall back to. Thrown before anything is written to the index, so
 * a caller in `auto` mode can safely fall back to tree-sitter.
 */
export class DotnetIndexerUnavailableError extends Error {
  override name = "DotnetIndexerUnavailableError";
}

/** Ensure the selected SDK can build the net10.0 source indexer.
 * Use the same cwd as dotnet run; global.json may constrain the real selection.
 */
function requireSourceSdk(cwd: string): void {
  let version: string;
  try {
    version = execFileSync("dotnet", ["--version"], { encoding: "utf-8", timeout: 5000, cwd }).trim();
  } catch (err) {
    const failure = err as { status?: number | null; stderr?: string | Buffer; stdout?: string | Buffer; signal?: string | null };
    const diagnostic = [failure.stderr, failure.stdout].map(value => value?.toString() ?? "").join("\n");
    if (globalToolUnavailable(err) || (!failure.signal && typeof failure.status === "number" &&
      /^\s*(?:No \.NET SDKs were found\.|A compatible \.NET SDK was not found\.)/m.test(diagnostic))) {
      throw new DotnetIndexerUnavailableError("The Roslyn source indexer requires a .NET 10 or later SDK.", { cause: err });
    }
    throw err;
  }

  const match = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version);
  if (!match) throw new Error(`Unexpected .NET SDK version output: ${version}`);
  if (Number(match[1]) < 10) {
    throw new DotnetIndexerUnavailableError(`The Roslyn source indexer requires a .NET 10 or later SDK; selected SDK is ${version}.`);
  }
}

export function hasCompatibleSourceSdk(cwd: string): boolean {
  try {
    requireSourceSdk(cwd);
    return true;
  } catch (err) {
    if (err instanceof DotnetIndexerUnavailableError) return false;
    throw err;
  }
}

/**
 * Run the .NET indexer, trying global tool first, then monorepo source.
 */
function runDotnetIndexer(
  dotnetProject: string,
  hashesJson: string,
  cwd: string,
): string {
  const args = [dotnetProject, "--existing-hashes", hashesJson];

  // 1. Try the global tool unless ARCBRIDGE_PREFER_SOURCE is set
  //    (useful for development/testing to ensure monorepo source is exercised)
  const preferSource = process.env.ARCBRIDGE_PREFER_SOURCE === "1";
  let globalToolError: unknown = null;
  if (!preferSource && hasGlobalTool()) {
    try {
      return execFileSync("arcbridge-dotnet-indexer", args, { ...EXEC_OPTIONS, cwd });
    } catch (err) {
      if (!globalToolUnavailable(err)) throw err;
      globalToolError = err;
      logWarn("Global tool arcbridge-dotnet-indexer failed, trying monorepo source fallback", err);
    }
  }

  // 2. Fall back to monorepo source (dotnet run --project)
  const indexerProject = resolveIndexerProject();
  if (!indexerProject) {
    const base =
      "Roslyn C# indexer not available. Either install the global tool " +
      "(`dotnet tool install -g arcbridge-dotnet-indexer`) or run from the ArcBridge monorepo.";
    if (globalToolError) {
      const msg = globalToolError instanceof Error ? globalToolError.message : String(globalToolError);
      throw new DotnetIndexerUnavailableError(`${base} Global tool was found but failed: ${msg}`, {
        cause: globalToolError,
      });
    }
    throw new DotnetIndexerUnavailableError(base);
  }

  requireSourceSdk(cwd);
  try {
    return execFileSync(
      "dotnet",
      ["run", "--project", indexerProject, "--no-build", "--", ...args],
      { ...EXEC_OPTIONS, cwd },
    );
  } catch (err) {
    // Retry with build (first run may not have been built)
    logWarn(".NET indexer --no-build run failed, retrying with build (expected on first run)", err);
    try {
      return execFileSync(
        "dotnet",
        ["run", "--project", indexerProject, "--", ...args],
        { ...EXEC_OPTIONS, cwd },
      );
    } catch (retryErr) {
      const message = retryErr instanceof Error ? retryErr.message : String(retryErr);
      throw new Error(`.NET indexer failed: ${message}`, { cause: retryErr });
    }
  }
}

/**
 * Index a .NET project by shelling out to the Roslyn-based .NET indexer.
 * Parses the JSON output and writes symbols/dependencies/routes to SQLite.
 */
export function indexDotnetProjectRoslyn(
  db: Database,
  options: DotnetIndexerOptions,
): IndexResult {
  const start = Date.now();
  const service = options.service ?? "main";
  const projectRoot = resolve(options.projectRoot);
  const scanRoot = resolve(options.scanRoot ?? options.projectRoot);

  // Find the .NET project/solution to analyze
  const dotnetProject = options.csprojPath ?? findDotnetProject(scanRoot);
  if (!dotnetProject) {
    throw new Error(
      "No .sln, .slnx or .csproj file found in project root. " +
      "The .NET indexer requires a project or solution file.",
    );
  }

  // The Roslyn tool emits paths relative to the .sln/.csproj directory. Re-base
  // them onto projectRoot so stored paths (and the symbol IDs derived from
  // them, which start with the path) are repo-relative and cross-service safe.
  const basisDir = resolve(dirname(dotnetProject));
  const storedPrefix = relative(projectRoot, basisDir).split(sep).join("/");
  // A solution dir outside projectRoot would produce "../" stored paths,
  // breaking the repo-relative path/ID contract (scanRoot/csprojPath are
  // caller-provided, so guard here rather than trusting every caller).
  if (storedPrefix.startsWith("..") || isAbsolute(storedPrefix)) {
    throw new Error(
      `.NET project '${dotnetProject}' resolves outside projectRoot '${projectRoot}' — stored paths must stay project-relative.`,
    );
  }
  const addPrefix = (p: string): string => (storedPrefix ? `${storedPrefix}/${p}` : p);
  const stripPrefix = (p: string): string =>
    storedPrefix && p.startsWith(`${storedPrefix}/`) ? p.slice(storedPrefix.length + 1) : p;

  // Get existing hashes for incremental indexing — keys are stored
  // (projectRoot-relative) paths; the tool compares against its own
  // solution-relative paths, so strip the prefix on the way in.
  const previousHashes = getExistingHashes(db, service, "csharp");
  const sameBackend = csharpBackendMatches(db, service, "roslyn");
  const existingHashes = sameBackend ? previousHashes : new Map<string, string>();
  const hashesJson = JSON.stringify(
    Object.fromEntries(
      [...existingHashes].map(([path, hash]) => [stripPrefix(path), hash]),
    ),
  );

  // Shell out to the .NET indexer — prefer global tool, fall back to monorepo source
  const stdout = runDotnetIndexer(dotnetProject, hashesJson, projectRoot);

  // Parse JSON output (take last line that looks like JSON to skip any build output)
  const lines = stdout.trim().split("\n");
  const jsonLine = lines.reverse().find((l) => l.startsWith("{"));
  if (!jsonLine) {
    throw new Error("No JSON output from .NET indexer");
  }

  let output: DotnetIndexerOutput;
  try {
    output = JSON.parse(jsonLine);
  } catch {
    throw new Error(
      `Failed to parse .NET indexer JSON output. First 200 chars: ${jsonLine.slice(0, 200)}`,
    );
  }

  // The .NET tool versions independently of this npm package, so an outdated
  // global tool would emit routes with no response types and field-level
  // contract checks would just go quiet. Warn per indexed .NET service (so a
  // multi-service repo repeats it once per service, not once per route).
  if (output.routes.length > 0 && !output.capabilities?.includes("responseType")) {
    logWarn(
      "The installed arcbridge-dotnet-indexer predates response-type extraction, " +
        "so field-level contract checks will be skipped. Update it with " +
        "`dotnet tool update -g arcbridge-dotnet-indexer`, or set " +
        "`indexing.csharp_indexer: tree-sitter` in .arcbridge/config.yaml.",
    );
  }

  // Remove stale symbols for changed + removed files (scoped by service +
  // language). Tool output is solution-relative — re-base to stored paths.
  return transaction(db, () => {
    const filesToClean = sameBackend
      ? [...output.changedFiles, ...output.removedFiles].map(addPrefix)
      : [...previousHashes.keys()];
    removeScopedSymbolsForFiles(db, filesToClean, service, "csharp");

    // All symbols from all projects in the solution go under one service.
    // In a typical .NET solution (MyApp.Api, MyApp.Domain, MyApp.Infrastructure),
    // these are layers of the same service, not separate services.
    // Agents can still filter by file_path prefix to scope to a specific layer.
    const symbols: ExtractedSymbol[] = output.symbols.map((s) => ({
      // The ID starts with the file path, so prefixing the whole string re-bases it
      id: addPrefix(s.id),
      name: s.name,
      qualifiedName: s.qualifiedName,
      kind: s.kind as ExtractedSymbol["kind"],
      filePath: addPrefix(s.filePath),
      startLine: s.startLine,
      endLine: s.endLine,
      startCol: s.startCol,
      endCol: s.endCol,
      signature: s.signature,
      returnType: s.returnType,
      docComment: s.docComment,
      isExported: s.isExported,
      isAsync: s.isAsync,
      contentHash: s.contentHash,
    }));

    writeSymbols(db, symbols, service, "csharp");

    // Write dependencies
    const deps: ExtractedDependency[] = output.dependencies.map((d) => ({
      sourceSymbolId: addPrefix(d.sourceSymbolId),
      targetSymbolId: addPrefix(d.targetSymbolId),
      kind: d.kind as ExtractedDependency["kind"],
    }));

    // Clear existing deps for service and re-insert
    db.prepare(
      "DELETE FROM dependencies WHERE source_symbol IN (SELECT id FROM symbols WHERE service = ? AND language = 'csharp')",
    ).run(service);
    writeDependencies(db, deps);

    // Clean up stale routes before inserting
    db.prepare("DELETE FROM routes WHERE service = ?").run(service);

    // Write routes
    if (output.routes.length > 0) {
      const insertRoute = db.prepare(`
        INSERT OR REPLACE INTO routes (id, route_path, kind, http_methods, has_auth, service, response_type)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      transaction(db, () => {
        for (const route of output.routes) {
          // Scope route ID by service so different services with the same
          // endpoint don't overwrite each other via INSERT OR REPLACE
          insertRoute.run(
            `${service}::${route.id}`,
            route.routePath,
            route.kind,
            JSON.stringify(route.httpMethods),
            route.hasAuth ? 1 : 0,
            service,
            // Unwrap here so both C# backends store the same shape: the resolver
            // emits "Task<ActionResult<UserDto>>", the detector wants "UserDto".
            route.responseType ? unwrapToTypeName(route.responseType) : null,
          );
        }
      });

    }

    recordCsharpBackend(db, service, "roslyn");
    return {
      symbolsIndexed: output.symbols.length,
      dependenciesIndexed: output.dependencies.length,
      componentsAnalyzed: 0, // N/A for .NET
      routesAnalyzed: output.routes.length,
      filesProcessed: output.filesProcessed,
      filesSkipped: output.filesSkipped,
      filesRemoved: output.removedFiles.length,
      durationMs: Date.now() - start,
    };
  });
}
