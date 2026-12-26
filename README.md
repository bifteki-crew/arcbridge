# ArcBridge

An MCP server that gives AI coding agents architectural awareness. It bridges arc42 documentation, structured planning, and code-level intelligence into a single queryable interface.

> **Early Access** — ArcBridge is under active development. The core features are stable and used in production, but APIs and templates may change between minor versions. We welcome feedback via [issues](https://github.com/bifteki-crew/arcbridge/issues).

[![npm version](https://img.shields.io/npm/v/@arcbridge/mcp-server)](https://www.npmjs.com/package/@arcbridge/mcp-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

<p align="center">
  <img src="docs/demo/adopt.gif" alt="arcbridge adopt reverse-engineers building blocks from an existing codebase, then drift-checks them" width="800">
  <br>
  <em><code>arcbridge adopt</code> reverse-engineers a building-block model from an existing codebase — then drift keeps it honest.</em>
</p>

## The Problem

Your AI agent starts every coding session blind to your architecture. It sees the current file, maybe some imports — but it doesn't know which module it's in, what quality requirements apply, or whether the change it's about to make violates a boundary the team agreed on last week.

ArcBridge fixes this by giving the agent a structured mental model of your project: building blocks with declared boundaries, testable quality scenarios, phased task plans, and drift detection that catches when code and docs diverge.

## How It Works

ArcBridge follows a repeatable convention: **Plan → Build → Sync → Review**.

```
  ┌─────────┐      ┌─────────┐      ┌─────────┐      ┌──────────┐
  │  PLAN   │ ───▸ │  BUILD  │ ───▸ │  SYNC   │ ───▸ │  REVIEW  │
  │         │      │         │      │         │      │          │
  │ Init    │      │ Code    │      │ Reindex │      │ Phase    │
  │ arc42   │      │ with    │      │ Detect  │      │ gates    │
  │ docs,   │      │ arch    │      │ drift   │      │ Quality  │
  │ phases, │      │ context │      │ Verify  │      │ checks   │
  │ quality │      │         │      │ quality │      │ Arc42    │
  │ goals   │      │         │      │         │      │ updates  │
  └─────────┘      └─────────┘      └─────────┘      └──────────┘
       ▲                                                    │
       └────────────────────────────────────────────────────┘
```

### Plan — define your architecture and goals

Run `arcbridge init` to scaffold a starting point tailored to your project type (Next.js, React, Angular, .NET, Unity, or API service). The generated building blocks, quality scenarios, and phase plans are **examples of the shape, not the plan to follow** — they show you the structure ArcBridge expects and give you something to iterate on immediately.

On an existing codebase, run `arcbridge adopt` to reverse-engineer building blocks from your real code instead of starting from the template ones (see [Adopting an existing codebase](#adopting-an-existing-codebase)).

The real value comes when you bring in your own specification — whether that's an existing design doc, a product brief, or a conversation with the Architect agent — and use it to create building blocks, phases, and quality scenarios that match *your* system. ArcBridge provides the tools to do this:

- **Building blocks** — named architectural modules (e.g. `auth-module`, `api-layer`) with declared code paths and interfaces. These are the backbone of drift detection: if code imports across blocks without a declared interface, ArcBridge flags it.
- **Quality scenarios** — testable requirements like "all API routes require authentication" or "no circular dependencies between modules", each linked to a building block and a category (security, performance, accessibility, reliability, maintainability).
- **Phase plan** — phases with concrete tasks, each tied to building blocks and quality scenarios. You can create, reorder, and extend phases throughout the project's lifetime — not just at the start.
- **Agent roles** — 7 specialized roles (Architect, Implementer, Security Reviewer, Quality Guardian, Phase Manager, Onboarding, Code Reviewer) plus a UX Reviewer for frontend projects. Each role has a system prompt, curated tool access, and quality focus.

As the project grows, this architecture documentation grows with it. When you add a new feature, you plan it as a new phase with tasks, the Architect proposes building block and arc42 updates, and the code index expands — giving you a clear history of how the architecture evolved and why.

### Build — code with architectural context

During development, the AI agent has access to 25 MCP tools. Instead of working file-by-file, it knows:

- Which **building block** a file belongs to, and what quality scenarios apply
- What **tasks** are in the current phase and their acceptance criteria
- Which **ADRs** (Architecture Decision Records) are relevant to the code being changed
- What **patterns** are established (error handling, validation, logging) in crosscutting concerns

When you add a new API route, the agent can tell you: *"This route is in the api-layer block. Quality scenario SEC-01 requires auth on all routes — should I add the middleware?"*

### Sync — detect drift between docs and code

After a coding session (or in CI via `arcbridge sync`), the sync loop runs in seconds:

1. **Reindex** — scan source code for symbols, dependencies, components, routes
2. **Detect drift** — compare architecture docs against code reality:
   - *Undocumented module* — code exists but no building block claims it
   - *Missing module* — a building block's code path is empty
   - *Dependency violation* — cross-block import without a declared interface (this blocks phase completion)
   - *Unlinked test* — a quality scenario points to a test file that doesn't exist
   - *Stale ADR* — a decision references deleted files
   - *New dependency* — a package was added without an ADR
   - *Contract violation* — a frontend calls an endpoint no service serves, uses a
     method it doesn't allow, or expects a response shape the backend doesn't return
3. **Verify quality** — run tests linked to quality scenarios and update pass/fail status
4. **Infer progress** — mark tasks as done when their acceptance criteria are met

### Across services — catch breaks the compiler can't see

Most drift is within one codebase. The expensive kind isn't: a frontend and a
backend, in different languages, quietly stop agreeing. Nothing fails to compile
on either side, and the break surfaces at runtime as `undefined`.

ArcBridge indexes both halves — the outbound `fetch`/`axios`/typed-client call
sites, and the routes your services expose — and compares them:

```
frontend/src/lib/api/speakers.ts expects field `fullName` from GET /api/speakers
but the endpoint returns `FullName` (casing differs).

frontend/src/lib/api/venues.ts calls DELETE /api/venues
but the endpoint only allows GET.
```

It checks the endpoint exists, the method is allowed, and — where the call site
annotates its expected type (`apiClient.get<UserDto>(url)`) and the endpoint
declares its DTO — that the field names and types line up. Casing, missing fields,
and type disagreements are reported per call site.

Deliberately silent when it can't be sure: if either side's shape is unknown, or
two services serve the same path with different types, it says nothing rather than
guessing. See the [fullstack example](https://github.com/bifteki-crew/arcbridge-example-fullstack)
for five breaks you can cause in one line each and watch get caught.

### Review — enforce quality at phase boundaries

When you're ready to move to the next phase, the Phase Manager checks gates:

- All tasks in the current phase must be done
- No drift errors (warnings are OK, dependency violations are not)
- Quality scenarios linked to the phase must have passing tests

If gates pass, the Architect proposes arc42 updates based on what changed. You review them in seconds instead of writing docs from scratch. If gates fail, you get specific blockers — not vague warnings.

## What Gets Created

When you run `arcbridge init`, it generates:

```
.arcbridge/
├── config.yaml                    # Project configuration
├── index.db                       # SQLite database (queryable via MCP)
├── arc42/
│   ├── 01-introduction.md         # Goals and stakeholders
│   ├── 02-constraints.md          # Technical, organizational, legal constraints
│   ├── 03-context.md              # System scope
│   ├── 04-solution-strategy.md    # Technology decisions and architecture approach
│   ├── 05-building-blocks.yaml      # Architecture decomposition
│   ├── 06-runtime-views.md        # Key scenarios
│   ├── 07-deployment.md           # Infrastructure
│   ├── 08-crosscutting.md         # Patterns and conventions
│   ├── 09-decisions/              # ADRs (one per file)
│   ├── 10-quality-scenarios.yaml  # Testable quality requirements
│   └── 11-risks-debt.md           # Risks and tech debt
├── plan/
│   ├── phases.yaml                # Phase plan
│   ├── tasks/                     # Task files per phase
│   └── sync-log.md                # Architecture sync events
└── agents/
    ├── architect.md               # Canonical agent role definitions
    ├── implementer.md
    ├── security-reviewer.md
    ├── quality-guardian.md
    ├── phase-manager.md
    ├── onboarding.md
    ├── code-reviewer.md
    └── ux-reviewer.md             # Only for UI templates (nextjs-app-router, react-vite)
```

Plus platform-specific configs:
- **Claude Code:** `CLAUDE.md`, `.claude/agents/`, `.mcp.json`
- **GitHub Copilot:** `.github/copilot-instructions.md`, `.github/agents/`
- **Codex CLI:** `AGENTS.md`, `.agents/skills/`
- **Gemini:** `.gemini/settings.json`, `.gemini/styleguide.md`, `.gemini/agents/`, `GEMINI.md`, `.agents/skills/`
- **OpenCode:** `opencode.json`, `OPENCODE.md`, `.opencode/agents/`, `.opencode/skills/`

## Quick Start

```bash
npm install -g arcbridge        # Install the CLI
cd your-project
arcbridge init                   # Initialize ArcBridge (auto-detects project type)
```

Then connect the MCP server to your AI agent:

**Claude Code** — create `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "arcbridge": {
      "command": "npx",
      "args": ["@arcbridge/mcp-server"]
    }
  }
}
```

**Codex CLI** — add to `~/.codex/config.toml`:

```toml
[mcp_servers.arcbridge]
command = "npx"
args = ["-y", "@arcbridge/mcp-server"]
```

**Gemini** — runs automatically when `--platform gemini` is passed during init. Creates `.gemini/settings.json` with MCP config, `.gemini/styleguide.md` for project instructions, and `.gemini/agents/` for role-based subagents.

**OpenCode** — runs automatically when `--platform opencode` is passed during init. Creates `opencode.json` with MCP config, `OPENCODE.md` for project instructions, and `.opencode/agents/` for role-based subagents.

Restart your AI agent — approve the MCP server when prompted, and all 25 architecture tools become available.

When running `arcbridge init`, use `--platform` to generate platform-specific instruction and configuration files for your selected AI agent(s). Multiple platforms can be combined (e.g., `--platform claude --platform codex`).

See the [walkthrough](docs/walkthrough.md) for a full step-by-step guide.

## Project Templates

ArcBridge auto-detects your project type and tailors the scaffolded architecture, building blocks, quality scenarios, and phase plans accordingly.

| Template | Building Blocks | Quality Scenarios | Detected By |
|----------|----------------|-------------------|-------------|
| **Next.js App Router** | auth, public-pages, api-layer, data-layer | 12-15 (incl. server/client boundary checks) | `next.config.*` |
| **React + Vite** | ui-shell, feature-modules, api-client, state-management | 12-15 (incl. bundle size, accessibility) | `vite.config.*` + React |
| **Angular** | app-shell, feature-modules, shared-lib, api-services | 12-15 (incl. change detection, lazy loading) | `angular.json` |
| **API Service** | api-gateway, business-logic, data-access, integration | 10-12 (incl. latency, auth, rate limiting) | Express/Fastify/Hono |
| **.NET Web API** | controllers, services, data-access, middleware | 10-12 (incl. DI, EF Core, middleware ordering) | `*.csproj` + ASP.NET |
| **Unity Game** | game-core, player-systems, ui-system, scene-management | 10-12 (incl. frame budget, memory, input) | `ProjectSettings/` |
| **Fullstack Next.js + .NET** | frontend-shell, frontend-components, api-controllers, api-services, shared-contracts | 12+ (incl. API contract consistency, cross-service auth) | Manual selection |

## Language Support

ArcBridge indexes code symbols and dependencies to power `arcbridge_query_symbols` and `arcbridge_get_dependency_graph`. Language is auto-detected from project files.

| Language | Status | Detection | Symbols | Dependencies | Routes |
|----------|--------|-----------|---------|--------------|--------|
| **TypeScript** | Stable | `tsconfig.json` | Full (TS compiler API) | imports, calls, extends, implements, type usage, JSX renders, context | Next.js App Router |
| **C#/.NET** | Stable | `.csproj` / `.sln` / `.slnx` / Unity markers | Full (Roslyn or tree-sitter) | imports, calls, extends, implements, type usage | ASP.NET Controllers, Minimal APIs |
| **Python** | Experimental | `pyproject.toml` / `requirements.txt` / `setup.py` | Functions, classes, methods, async, constants, docstrings | calls, extends, type usage | FastAPI, Flask |
| **Go** | Experimental | `go.mod` | Functions, structs, interfaces, methods, constants, doc comments | calls, struct/interface embedding, type usage | Gin, Chi, net/http |

> **Experimental** means the indexer works and is tested, but has not been validated on a wide range of real-world projects. No project templates for Python/Go yet — use `arcbridge init` with an existing template and customize, or set up `.arcbridge/` manually.

## Agent Roles

ArcBridge ships with 7 core roles plus a UX Reviewer for frontend templates. Each role specializes AI behavior with a system prompt, tool access constraints, and quality focus areas. Platform adapters translate these into Claude Code agents, Copilot agents, Codex skills, or Gemini subagents.

| Role | Purpose | When It Runs |
|------|---------|--------------|
| **Architect** | Design decisions, building block decomposition, ADR creation | Phase gates |
| **Implementer** | Feature development within established architecture | Phase gates |
| **Security Reviewer** | OWASP checks, auth, secrets, boundaries | Phase gates |
| **Quality Guardian** | Performance, accessibility, coverage, circular deps | Phase gates |
| **Phase Manager** | Task progress, phase gate enforcement, sync triggers | Phase gates |
| **Onboarding** | Explains the project to new or returning developers | On-demand |
| **Code Reviewer** | Logic bugs, edge cases, pattern violations, simplicity | On-demand |
| **UX Reviewer** | Usability, accessibility, design consistency (frontend only) | On-demand |

The first 5 roles participate in the automatic Plan → Build → Sync → Review loop. Onboarding, Code Reviewer, and UX Reviewer are opt-in — invoke them when you want a second pair of eyes.

Roles are loaded from `.arcbridge/agents/*.md` files. Edit the markdown frontmatter to customize tools, quality focus, and model preferences per role.

## MCP Tools (25)

> **Upgrading from ≤ 0.9.x?** 0.10.0 consolidated the tool surface from 35 to 25 tools (smaller schemas, fewer near-duplicates for agents to choose between). See the [CHANGELOG](CHANGELOG.md) for the full old → new mapping.

### Lifecycle

| Tool | Description |
|------|-------------|
| `arcbridge_init_project` | Initialize ArcBridge in a project directory |
| `arcbridge_get_project_status` | Current phase, task completion, quality summary |

### Architecture

| Tool | Description |
|------|-------------|
| `arcbridge_get_building_blocks` | All blocks with code paths and quality links; pass `block_id` for the deep view (ADRs, tasks, scenarios) |
| `arcbridge_quality_scenarios` | List quality scenarios (filter by category/status/priority) or update a scenario's status and linked tests (`action`) |
| `arcbridge_get_relevant_adrs` | ADRs for a file path or building block |

### Planning

| Tool | Description |
|------|-------------|
| `arcbridge_get_phase_plan` | Phase plan with tasks and gates; `view: tasks` shows one phase's task list (defaults to the active phase) |
| `arcbridge_manage_tasks` | Create, update, or delete tasks (`action`) — batch delete via task_ids |
| `arcbridge_manage_phases` | Create or delete phases, or complete one against its gates (`action`) |

### Code Intelligence

| Tool | Description |
|------|-------------|
| `arcbridge_reindex` | Index/re-index code symbols — TypeScript, C#, Python (experimental), Go (experimental) |
| `arcbridge_propose_building_blocks` | Reverse-engineer building blocks from existing code (brownfield adoption) |
| `arcbridge_query_symbols` | Search symbols by name/kind/path/block, or pass `symbol_id` for full detail with source and relationships |
| `arcbridge_get_dependency_graph` | Import/dependency graph for a module |

### React & Next.js

| Tool | Description |
|------|-------------|
| `arcbridge_get_component_graph` | Component hierarchy with props, state, and context flow |
| `arcbridge_get_route_map` | Next.js App Router routes with layouts, middleware, auth |
| `arcbridge_get_boundary_analysis` | Server/client boundary analysis and potential leaks |

### Architecture Bridge

| Tool | Description |
|------|-------------|
| `arcbridge_check_drift` | Detect drift between architecture docs and code |
| `arcbridge_get_guidance` | Context-aware guidance for a file path or building block |
| `arcbridge_get_open_questions` | Unresolved architectural questions and risks |
| `arcbridge_arc42` | Read or update arc42 sections, or propose doc updates from recent code changes (`action`) |
| `arcbridge_get_practice_review` | 5-dimension review: architecture, security, testing, docs, complexity |

### Roles & Sync

| Tool | Description |
|------|-------------|
| `arcbridge_activate_role` | Load agent role with tools, quality focus, and pre-loaded context |
| `arcbridge_verify_scenarios` | Run linked tests for quality scenarios and update pass/fail status |
| `arcbridge_run_role_check` | Run a role's quality checks against a file or building block |

### Metrics

| Tool | Description |
|------|-------------|
| `arcbridge_record_activity` | Record agent activity — model, tokens, cost, duration, quality snapshot |
| `arcbridge_get_metrics` | Query/aggregate activity by model, task, phase, tool, or day; `format: json/csv/markdown` exports to a file |

## CLI

The `arcbridge` CLI enables CI integration and command-line workflows.

```bash
arcbridge init                  # Initialize ArcBridge (auto-detects project type)
arcbridge adopt                 # Propose building blocks from existing code (--apply to write)
arcbridge sync                  # Reindex, detect drift, infer tasks, update sync point
arcbridge status                # Show project status
arcbridge drift                 # Check for architecture drift
arcbridge drift --reindex       # Self-contained drift check for CI (reindex first)
arcbridge drift --base main     # Only report drift on files changed since <ref> (PR-incremental)
arcbridge report                # Generate a self-contained HTML health + activity report

arcbridge sync --json           # JSON output for CI pipelines
arcbridge report --json         # Report data as JSON instead of HTML
arcbridge status --dir /path/to/project
```

`report` writes a single self-contained HTML file (default `.arcbridge/reports/report.html`, no external assets — open it directly or attach it to a CI run). It has two halves: **architecture health** — building blocks, open drift by kind and block, quality-scenario pass rate, phase/task progress, and documentation staleness (days since each block last synced, the convention's "docs within one coding session" signal) — and **agent activity** — tokens, cost, duration and drift-over-time from recorded telemetry. The architecture half always works from the committed model; the activity half needs `metrics.auto_record: true` (or agents calling `arcbridge_record_activity`) and tells you so when empty.

The `sync` command runs the full sync loop: reindex symbols, detect drift, infer task statuses, and store a git sync point. The generated GitHub Action workflow (`.github/workflows/arcbridge-sync.yml`) uses this command automatically.

### Adopting an existing codebase

On a brownfield project, `arcbridge adopt` reverse-engineers a building-block decomposition from your indexed code — clustering files by directory and deriving each block's dependencies from the real symbol graph — so you don't hand-write building blocks. After `arcbridge adopt --apply`, every indexed file maps to a block (zero `undocumented_module` drift); the auto-generated responsibilities are placeholders to refine. See [docs/adopting-existing-codebases.md](docs/adopting-existing-codebases.md).

## Development

### Prerequisites

- Node.js 22.16+
- pnpm 9+

### Build from source

```bash
pnpm install
pnpm build
```

For local development, point your MCP config at the built output:

```json
{
  "mcpServers": {
    "arcbridge": {
      "command": "node",
      "args": ["/path/to/packages/mcp-server/dist/index.js"]
    }
  }
}
```

### Commands

```bash
pnpm check      # typecheck + lint + test
pnpm test        # vitest
pnpm lint        # eslint
pnpm typecheck   # tsc --noEmit
pnpm build       # tsup (all packages)
```

### Package Structure

```
packages/
├── core/        # Schemas, DB, templates, generators, indexer, drift, git, sync (no MCP dependency)
├── adapters/    # Claude + Copilot + Codex + Gemini + OpenCode config generators
├── cli/         # CLI binary (arcbridge init, sync, status, drift)
└── mcp-server/  # MCP server with tool registration
```

## Roadmap

- **Phase 0** (done): Scaffolding, schemas, templates, generators — 10 MCP tools
- **Phase 1** (done): TypeScript Compiler API — symbol extraction, dependency graphs — 14 MCP tools
- **Phase 2** (done): React & Next.js — component graphs, route maps, server/client boundaries — 17 MCP tools
- **Phase 3** (done): Architecture bridge — drift detection, guidance, open questions — 20 MCP tools
- **Phase 3.5** (done): Git integration — arc42 update proposals, practice reviews — 22 MCP tools
- **Phase 4** (done): Planning & sync loop — phase gates, role activation, task inference, sync triggers — 24 MCP tools
- **Phase 5** (done): Polish & hardening — roles loaded from files, CLI binary with sync/status/drift commands, test runner integration (`verify_scenarios`), 3 project templates (nextjs-app-router, react-vite, api-service) — 25 MCP tools
- **Phase 5.5** (done): Release prep — `arcbridge init` CLI command, walkthrough docs, CI workflows, npm publish setup — 32 MCP tools
- **v0.2.x** (done): Unity game template, `create_phase`/`delete_phase` tools, batch task deletion, post-init tailoring guidance — 33 MCP tools, 5 project templates
- **v0.3.x** (done): Codex + Gemini adapters, `update_arc42_section` tool, arc42 sections 02+04, extensible quality categories, phase filtering, react-vite component graph fix, shared skills, `--force` flag — 34 MCP tools, 4 platform adapters
- **v0.4.x** (done): Angular template, Angular `@Component` detection in indexer, dependency updates (all security vulnerabilities resolved), OpenCode platform adapter, README restructure — 6 project templates, 5 platform adapters, 457 tests
- **v0.5.0** (done): Python and Go indexer support (experimental) via tree-sitter WASM, Windows MCP config support, language-scoped incremental indexing, init resilience improvements — 510 tests
- **v0.6.0** (done): Route analysis for Python (FastAPI, Flask) and Go (Gin, Chi, net/http), fullstack Next.js + .NET template, service-scoped route IDs to prevent cross-service collisions — 7 project templates, 530 tests
- **v0.6.1** (done): Auto-recreate `index.db` from YAML when missing (fresh clones, `git clean`)
- **v0.6.2 / v0.6.3** (done): Data-safety hardening — atomic writes for source-of-truth files, `refreshFromDocs` rollback on malformed input, service-scoped component cleanup, stderr logging, and path-traversal containment
- **v0.7.0** (done): Monorepo per-service indexing — each configured service indexed by its own tsconfig and merged into one DB; `arcbridge drift --reindex` for self-contained CI checks; api-service template fix; ArcBridge now indexes itself with a CI drift gate
- **v0.8.0** (done): **`arcbridge adopt`** — reverse-engineer building blocks from an existing codebase (clusters files, derives interfaces from the real symbol graph); `arcbridge_propose_building_blocks` MCP tool — 35 MCP tools, 578 tests
- **v0.9.0** (done): Drift-check GitHub Action with a sticky PR comment and severity gate; end-to-end MCP integration tests
- **v0.10.0** (done): MCP tool consolidation — 35 → 25 tools (smaller schemas, fewer near-duplicates for an agent to choose between); see the [CHANGELOG](CHANGELOG.md) for the old → new mapping
- **v0.11.0** (done): Validation corpus + deterministic token-savings harness (`@arcbridge/bench`); **diff-scoped drift** (`arcbridge drift --base <ref>`) so a PR is checked against what it actually changed
- **v0.12.0** (done): **Cross-service contracts** — multi-service indexing for C#/Python/Go, outbound `fetch`/`axios` call sites indexed as the consumer half, and `contract_violation` drift when a call targets an endpoint no service serves or a method it doesn't allow
- **v0.13.0** (done): **Field-level contract checks** — casing, missing-field and type mismatches between a frontend's declared response type and the backend DTO; **`arcbridge report`**, a self-contained HTML architecture-health dashboard — 25 MCP tools, 669 tests
- **v0.14.0** (done): Correctness release, almost all of it found by building and pushing a real fullstack example: Roslyn response-type extraction (`csharp_indexer: auto` had silently disabled every field-level check), name-scoped call resolution, Next.js routes in monorepo services, and several generated-artifact fixes — 713 tests
- **v0.15.0** (done): Reporting what the tool *cannot* verify instead of staying silent — `contract_unverifiable` drift, the architecture map embedded in every agent's instruction file (because an unattended agent given the tools called them zero times), `adopt --apply --merge` so re-adopting no longer discards authored prose, and two High advisories patched in the published .NET tool — 751 tests

**Next:** the multi-step autonomous benchmark needs a redesign before it can report anything. The harness runs, but run-to-run variance swamps the effect: one arm moved 40% between identical runs and the between-arm difference changed sign. The task has to be one where misplacement is actually reachable, and adoption has to be separated from efficacy. See [`packages/bench/AUTONOMOUS.md`](packages/bench/AUTONOMOUS.md) for what the current runs do and do not show, and [`docs/arcbridge-improvement-plan.md`](docs/arcbridge-improvement-plan.md).

See [`docs/arcbridge-project-plan.md`](docs/arcbridge-project-plan.md) for the full specification and [CHANGELOG.md](CHANGELOG.md) for detailed release notes.

## Worked examples

Two public repositories, both with a committed `.arcbridge/` model and a drift check in CI:

| Repository | Shape | What it shows |
|---|---|---|
| [arcbridge-example-bookmarks] | Single-service Next.js | Adopting ArcBridge on an existing codebase |
| [arcbridge-example-fullstack] | Next.js + ASP.NET Core, 11 blocks, 12 DTOs | Cross-boundary contract checking, with five breaks you can cause in one line each |

[arcbridge-example-bookmarks]: https://github.com/bifteki-crew/arcbridge-example-bookmarks
[arcbridge-example-fullstack]: https://github.com/bifteki-crew/arcbridge-example-fullstack

## Does it actually save tokens?

Partly measured, and the harness is in this repo — run `pnpm --filter @arcbridge/bench bench:tokens`
to reproduce. For each question it compares the tokens in ArcBridge's tool response against the
tokens in the files an agent would otherwise read, using a real BPE tokenizer.

Measured on **real repositories** (this monorepo and the fullstack example), not toy fixtures:

| Question | Baseline | ArcBridge | Saving |
|---|--:|--:|--:|
| What does `detectDrift` do and who calls it? | 51,315 | 1,047 | 98% |
| What's in the core package and what does it depend on? | 215,069 | 1,072 | 99.5% |
| What endpoints does the API expose? | 2,012 | 384 | 81% |
| Which components exist, and which are client components? | 5,293 | 420 | 92% |

Where these numbers **don't** support a claim, which matters more than the numbers:

- **"How is this codebase organized?" measures 97–99%, and that's an upper bound.** Its baseline is
  *read every indexed file* — the ceiling, not what a real agent does. Treat the targeted questions
  above as the defensible figure.
- **The contract check scores 99.7% and shouldn't be quoted.** On a clean repo it answers "no drift
  detected" in 18 tokens while the baseline reads both sides of a service boundary — real work, but
  it's measuring a cheap negative result.
- **Quality-scenario questions are excluded entirely.** That knowledge isn't in source code, so no
  set of files answers it and any percentage would be invented.
- **On small fixtures the single-symbol question goes *negative*** (−133%): a rich tool response can
  exceed simply reading a two-line file. That's a scale artifact, reported rather than hidden — the
  identical question is +98% on a real repo.

This is a deterministic proxy, not a live-agent evaluation. The multi-step autonomous benchmark —
which measures architectural drift accumulated over an unattended loop, not just tokens — is next.
See [`packages/bench/README.md`](packages/bench/README.md) for full methodology.


## Troubleshooting & FAQ

**The MCP server won't connect / the agent doesn't see ArcBridge tools.**
Check that Node.js is ≥ 22.16 (`node --version`) — ArcBridge uses the built-in `node:sqlite`. Confirm your MCP config points at `npx @arcbridge/mcp-server`, then fully restart the agent (MCP servers are loaded at startup). Most tools take a `target_dir` — pass the absolute project path.

**How do I adopt ArcBridge on an existing codebase?**
Run `arcbridge init` then `arcbridge adopt` — it reverse-engineers building blocks from your code instead of leaving you to hand-write them. See [Adopting an existing codebase](docs/adopting-existing-codebases.md). There are two complete worked examples — see [Worked examples](#worked-examples).

**I have a monorepo — how do I index all the packages?**
List each package under `services` in `.arcbridge/config.yaml` with its `path` and `tsconfig` (relative to `path`). `arcbridge sync`/`adopt` index each service by its own tsconfig and merge them into one model. Per-service indexing currently covers TypeScript.

**How do I run drift in CI?**
Use the [ArcBridge Drift Check action](action/README.md):

```yaml
- uses: actions/checkout@v4
- uses: bifteki-crew/arcbridge/action@v0.15.0   # pin to a release tag or commit SHA in real workflows
```

It runs `arcbridge drift --reindex` (self-contained — rebuilds the index from the committed `.arcbridge/` YAML on a fresh checkout), writes a job summary, keeps a sticky PR comment updated, and fails on drift at/above a configurable severity threshold. Prefer pinning the action to a release tag or full commit SHA over `@main` (see the [action README](action/README.md)). Or call `arcbridge drift --reindex` directly — it exits non-zero on error-severity drift.

**`index.db` is missing after a fresh clone / `git clean`.**
That's expected — `index.db` is a derived cache and is gitignored. ArcBridge recreates it from the YAML/markdown sources automatically on the next command.

**`arcbridge init` didn't index anything ("0 files").**
The TypeScript indexer needs a `tsconfig.json` (per service for monorepos). For C#/.NET the Roslyn backend needs the .NET 10+ SDK; without it, ArcBridge falls back to a tree-sitter parser that needs no SDK.

## License

[MIT](LICENSE)
