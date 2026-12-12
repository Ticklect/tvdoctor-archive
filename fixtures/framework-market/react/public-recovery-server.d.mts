export interface ReactPublicRecoveryServer {
  readonly origin: string;
  close(): Promise<void>;
}
export function startReactPublicRecovery(stateFile: string): Promise<ReactPublicRecoveryServer>;
