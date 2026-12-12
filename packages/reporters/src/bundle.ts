import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import type { TVDoctorReportV1 } from "@tvdoctor/protocol";
import { assertPortableRelativePath, type ArtifactStore } from "./artifact-store.js";
import { renderAiCoderReportFromSanitised } from "./render-ai.js";
import { renderCiSummaryFromSanitised, renderJunitReportFromSanitised, type CiFailureThreshold } from "./render-ci.js";
import { renderReportHtmlFromSanitised, type ReportHtmlSidecarLink } from "./render-html.js";
import { renderReportMarkdownFromSanitised } from "./render-markdown.js";
import { renderReportJsonFromSanitised, sanitiseReportForOutput } from "./report-builder.js";

export interface ReportBundleOutput {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface ReportBundle {
  readonly reportJson: ReportBundleOutput;
  readonly reportHtml: ReportBundleOutput;
  readonly reportMarkdown: ReportBundleOutput;
  readonly aiReportMarkdown: ReportBundleOutput;
  readonly ciSummaryMarkdown?: ReportBundleOutput;
  readonly junitXml?: ReportBundleOutput;
}

export interface ReportBundleOptions {
  readonly ci?: { readonly failOn: CiFailureThreshold };
  /** Optional local files linked only from this HTML render, never canonical report JSON. */
  readonly htmlSidecars?: readonly ReportHtmlSidecarLink[];
}

interface PendingBundleFile {
  readonly relativePath: string;
  readonly mediaType: string;
  readonly content: string;
}

/** Keep file hashing bounded while reporting the earliest invalid artifact. */
async function verifyArtifactsInOrder(store: ArtifactStore, artifacts: TVDoctorReportV1["artifacts"]): Promise<void> {
  const batchSize = 8;
  for (let offset = 0; offset < artifacts.length; offset += batchSize) {
    const batch = artifacts.slice(offset, offset + batchSize);
    const results = await Promise.allSettled(batch.map(async (artifact) => {
      if (artifact.status === "available") await store.verifyAvailableArtifact(artifact);
    }));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}

async function writeOutput(store: ArtifactStore, file: PendingBundleFile): Promise<ReportBundleOutput> {
  const absolutePath = await store.writeBundleFile(file.relativePath, file.content);
  const bytes = Buffer.from(file.content, "utf8");
  return {
    absolutePath,
    relativePath: file.relativePath,
    mediaType: file.mediaType,
    byteLength: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * Write all derivative formats from the exact same canonical report model.
 * report.json is committed last so its presence signals a complete bundle.
 */
export async function writeReportBundle(
  store: ArtifactStore,
  report: TVDoctorReportV1,
  options: ReportBundleOptions = {},
): Promise<ReportBundle> {
  const safe = sanitiseReportForOutput(report);
  for (const sidecar of options.htmlSidecars ?? []) assertPortableRelativePath(sidecar.href);
  // Do not publish a report which advertises missing, redirected, or mutated
  // evidence. This check intentionally happens before the first derivative is
  // written so report.json can never bless an unverifiable artifact inventory.
  await verifyArtifactsInOrder(store, safe.artifacts);
  await store.prepareReportBundleWrite();
  const html = await writeOutput(store, {
    relativePath: "report.html",
    mediaType: "text/html",
    content: renderReportHtmlFromSanitised(
      safe,
      options.htmlSidecars === undefined ? {} : { sidecars: options.htmlSidecars },
    ),
  });
  const markdown = await writeOutput(store, {
    relativePath: "exports/portable-summary.md",
    mediaType: "text/markdown",
    content: renderReportMarkdownFromSanitised(safe, "../"),
  });
  const aiMarkdown = await writeOutput(store, {
    relativePath: "exports/agent-fix-tasks.md",
    mediaType: "text/markdown",
    content: renderAiCoderReportFromSanitised(safe),
  });
  const ciSummary = options.ci === undefined ? undefined : await writeOutput(store, {
    relativePath: "exports/ci-summary.md",
    mediaType: "text/markdown",
    content: renderCiSummaryFromSanitised(safe, options.ci.failOn),
  });
  const junit = options.ci === undefined ? undefined : await writeOutput(store, {
    relativePath: "exports/junit.xml",
    mediaType: "application/xml",
    content: renderJunitReportFromSanitised(safe, options.ci.failOn),
  });
  const json = await writeOutput(store, {
    relativePath: "report.json",
    mediaType: "application/json",
    content: renderReportJsonFromSanitised(safe),
  });
  return {
    reportJson: json,
    reportHtml: html,
    reportMarkdown: markdown,
    aiReportMarkdown: aiMarkdown,
    ...(ciSummary === undefined ? {} : { ciSummaryMarkdown: ciSummary }),
    ...(junit === undefined ? {} : { junitXml: junit }),
  };
}
