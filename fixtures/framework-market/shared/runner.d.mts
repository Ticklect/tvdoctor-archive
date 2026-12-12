export const FRAMEWORKS: readonly ["react", "next", "vue", "svelte"];
export function installedFramework(name: string): boolean;
export interface FrameworkServer {
  readonly origin: string;
  readonly name: string;
  readonly upstreamPort: number;
  readonly events: string[];
  repairInvoice(): void;
  introduceSettingsRegression(): void;
  denySettings(): void;
  reset(): void;
  rawFrameworkLog(): string;
  close(): Promise<void>;
}
export function startFramework(name: string, secret: string, options?: {
  /** Delays only the framework's protected heading, not its login or buttons. */
  readonly markerDelayMs?: number;
}): Promise<FrameworkServer>;
