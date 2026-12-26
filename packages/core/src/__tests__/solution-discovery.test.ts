import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProjectLanguage, discoverDotnetServices } from "../indexer/index.js";
import {
  findDotnetProject,
  isSolutionFile,
  parseSolutionProjects,
  pickSolutionFile,
  solutionName,
} from "../indexer/dotnet-indexer.js";

// Pure discovery logic: no .NET SDK needed. The Roslyn round-trip through a
// .slnx lives in dotnet-indexer.test.ts.

describe("solution file helpers", () => {
  it("recognises both solution formats, case-insensitively", () => {
    expect(isSolutionFile("Shop.sln")).toBe(true);
    expect(isSolutionFile("Shop.slnx")).toBe(true);
    expect(isSolutionFile("SHOP.SLNX")).toBe(true);
    expect(isSolutionFile("Shop.csproj")).toBe(false);
    expect(isSolutionFile("Shop.sln.bak")).toBe(false);
  });

  it("strips the extension without mangling the name", () => {
    // `"Shop.slnx".replace(".sln", "")` gave "Shopx": the bug init had
    expect(solutionName("Shop.slnx")).toBe("Shop");
    expect(solutionName("Shop.sln")).toBe("Shop");
    expect(solutionName("/repo/My.Company.App.slnx")).toBe("My.Company.App");
  });

  it("prefers .sln when both formats are present, else takes .slnx", () => {
    expect(pickSolutionFile(["App.slnx", "App.sln"])).toBe("App.sln");
    expect(pickSolutionFile(["README.md", "App.slnx"])).toBe("App.slnx");
    expect(pickSolutionFile(["App.csproj"])).toBeNull();
  });
});

describe(".slnx discovery", () => {
  let root: string;

  const touchProject = (relPath: string): void => {
    const full = join(root, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, '<Project Sdk="Microsoft.NET.Sdk" />\n', "utf-8");
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "arcbridge-slnx-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds a solution whose projects all live in subfolders (the .NET 10 default layout)", () => {
    // Exactly what `dotnet new sln` + `dotnet sln add` produce with the .NET 10 SDK.
    // Before .slnx support this directory was detected as TypeScript.
    touchProject("src/Shop.Api/Shop.Api.csproj");
    touchProject("src/Shop.Domain/Shop.Domain.csproj");
    touchProject("tests/Shop.Api.Tests/Shop.Api.Tests.csproj");
    writeFileSync(
      join(root, "Shop.slnx"),
      [
        "<Solution>",
        '  <Folder Name="/src/">',
        '    <Project Path="src/Shop.Api/Shop.Api.csproj" />',
        '    <Project Path="src/Shop.Domain/Shop.Domain.csproj" />',
        "  </Folder>",
        '  <Folder Name="/tests/">',
        '    <Project Path="tests/Shop.Api.Tests/Shop.Api.Tests.csproj" />',
        "  </Folder>",
        "</Solution>",
      ].join("\n"),
      "utf-8",
    );

    expect(findDotnetProject(root)).toBe(join(root, "Shop.slnx"));
    expect(detectProjectLanguage(root)).toBe("csharp");

    const services = discoverDotnetServices(root);
    expect(services.map((s) => [s.name, s.path, s.isTestProject])).toEqual([
      ["Shop.Api", "src/Shop.Api", false],
      ["Shop.Domain", "src/Shop.Domain", false],
      ["Shop.Api.Tests", "tests/Shop.Api.Tests", true],
    ]);
  });

  it("tolerates the variations valid XML allows", () => {
    touchProject("src/A/A.csproj");
    touchProject("src/B & C/BC.csproj");
    touchProject("src/D/D.csproj");
    touchProject("src/E/E.csproj");
    writeFileSync(
      join(root, "Mixed.slnx"),
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<Solution>",
        "  <Configurations><Platform Name=\"Any CPU\" /></Configurations>",
        // attribute order, other attributes, single quotes
        "  <Project Type='Classic C#' Path='src/A/A.csproj' Id=\"8f2c\" />",
        // XML entity in the path
        '  <Project Path="src/B &amp; C/BC.csproj" />',
        // Windows separators
        '  <Project Path="src\\D\\D.csproj">',
        '    <BuildType Project="Release" />',
        "  </Project>",
        // spacing around '='
        '  <Project   Path = "src/E/E.csproj"/>',
        // commented-out project must be ignored
        '  <!-- <Project Path="src/Gone/Gone.csproj" /> -->',
        // non-C# projects are skipped, matching .sln behaviour
        '  <Project Path="web/app.esproj" />',
        '  <Project Path="lib/Lib.fsproj" />',
        // a <File> under a folder is not a project
        '  <Folder Name="/Solution Items/"><File Path="README.md" /></Folder>',
        "</Solution>",
      ].join("\n"),
      "utf-8",
    );

    const projects = parseSolutionProjects(join(root, "Mixed.slnx"));
    expect(projects.map((p) => [p.name, p.path])).toEqual([
      ["A", "src/A"],
      ["BC", "src/B & C"],
      ["D", "src/D"],
      ["E", "src/E"],
    ]);
  });

  it("skips projects listed in the solution but missing on disk", () => {
    touchProject("src/Here/Here.csproj");
    writeFileSync(
      join(root, "Partial.slnx"),
      '<Solution><Project Path="src/Here/Here.csproj" /><Project Path="src/Gone/Gone.csproj" /></Solution>',
      "utf-8",
    );

    expect(parseSolutionProjects(join(root, "Partial.slnx")).map((p) => p.name)).toEqual(["Here"]);
  });

  it("still parses classic .sln files the same way", () => {
    touchProject("src/Api/Api.csproj");
    writeFileSync(
      join(root, "Classic.sln"),
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Api", "src\\Api\\Api.csproj", "{1}"\nEndProject\n',
      "utf-8",
    );

    expect(discoverDotnetServices(root).map((s) => [s.name, s.path])).toEqual([["Api", "src/Api"]]);
  });
});
