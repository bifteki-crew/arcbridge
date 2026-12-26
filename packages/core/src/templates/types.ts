export interface InitProjectInput {
  name: string;
  template: "nextjs-app-router" | "react-vite" | "api-service" | "dotnet-webapi" | "unity-game" | "angular-app" | "fullstack-nextjs-dotnet";
  features: string[];
  quality_priorities: string[];
  platforms: string[];
  projectRoot?: string;
  /** For multi-project .NET solutions: services discovered from the .sln/.slnx */
  dotnetServices?: Array<{ name: string; path: string }>;
}

export interface TemplateOutput {
  frontmatter: Record<string, unknown>;
  body: string;
}
