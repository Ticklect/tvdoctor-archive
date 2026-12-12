/** Stable reasons only. Never embed exception messages, URLs, auth marker names or DOM text. */
export type EvidenceFailureCode =
  | "evidence-interrupted"
  | "evidence-timeout"
  | "evidence-prepared-route-invalid"
  | "evidence-route-mismatch"
  | "evidence-auth-unproven"
  | "evidence-source-unbound"
  | "evidence-modal-state-drift"
  | "evidence-rule-nonrecurrence"
  | "evidence-input-unavailable"
  | "evidence-operation-failed";

export class EvidenceCaptureFailure extends Error {
  readonly code: EvidenceFailureCode;
  constructor(code: EvidenceFailureCode) {
    super(code);
    this.name = "EvidenceCaptureFailure";
    this.code = code;
  }
}

export function safeEvidenceFailureReason(error: unknown, signal?: AbortSignal): string {
  const code = signal?.aborted === true ? "evidence-interrupted"
    : error instanceof EvidenceCaptureFailure ? error.code : "evidence-operation-failed";
  return `Fresh issue evidence was unavailable (${code}).`;
}
