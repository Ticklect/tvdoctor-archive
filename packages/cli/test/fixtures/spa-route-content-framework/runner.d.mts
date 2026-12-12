export type SpaFramework = "react" | "next";
export function installedSpaFramework(framework: SpaFramework): boolean;
export interface SpaFrameworkServer {
  readonly origin: string;
  metrics(): Promise<{ readonly unsafeHits: number; readonly requests: readonly string[] }>;
  close(): Promise<void>;
}
export function startSpaFramework(framework: SpaFramework, parent: string): Promise<SpaFrameworkServer>;
