import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveLocalUi } from "../src/local-ui.js";

describe("local session recent-run evidence browsing", () => {
  it("does not cross session boundaries or allow cross-origin history and detail reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-history-isolation-"));
    const original = await serveLocalUi({ outputRoot: root,
      async runScan() { return { exitCode: 1, result: { status: "completed", issueCount: 1,
        highestSeverity: "high" as const, reportPath: null, details: [] } }; },
    });
    let replacement: Awaited<ReturnType<typeof serveLocalUi>> | undefined;
    try {
      const html = await (await fetch(original.url)).text();
      const csrf = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
      expect(csrf).toBeDefined();
      const response = await fetch(original.url + "/api/scans", {
        method: "POST", headers: { Origin: original.url, "X-TVDoctor-CSRF": csrf ?? "",
          "Content-Type": "application/json" },
        body: JSON.stringify({ url: "http://127.0.0.1:4173/", type: "navigation",
          input: "keyboard", mode: "quick", recordVideo: false }),
      });
      expect(response.status).toBe(202);
      const { id } = await response.json() as { id: string };
      expect((await fetch(original.url + "/api/jobs/" + id)).status).toBe(200);
      for (const path of ["/api/history", "/api/jobs/" + id]) {
        expect((await fetch(original.url + path, {
          headers: { Origin: "https://unrelated.example" },
        })).status).toBe(403);
        expect((await fetch(original.url + path, {
          headers: { "Sec-Fetch-Site": "cross-site" },
        })).status).toBe(403);
      }
      // A second localhost server may even share an output root, but it must
      // never inherit the first server's in-memory job membership or URLs.
      replacement = await serveLocalUi({ outputRoot: root,
        async runScan() { throw new Error("unexpected scan"); },
      });
      const other = await (await fetch(replacement.url + "/api/history")).json() as { jobs: unknown[] };
      expect(other.jobs).toEqual([]);
      expect((await fetch(replacement.url + "/api/jobs/" + id)).status).toBe(404);
      expect((await fetch(replacement.url + "/reports/" + id + "/report.json")).status).toBe(404);
    } finally {
      await replacement?.close();
      await original.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exposes at most ten private-session safe job summaries and exact UUID details, never targets or source prose", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-local-history-"));
    const leaked = "private-secret-marker-9876";
    const server = await serveLocalUi({ outputRoot: root,
      async runScan() {
        return { exitCode: 1, result: { status: "completed" as const, issueCount: 2,
          highestSeverity: "high" as const, reportPath: null,
          details: [leaked] } };
      },
    });
    try {
      const html = await (await fetch(server.url)).text();
      const csrf = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(html)?.[1];
      if (csrf === undefined) throw new Error("Local CSRF token missing");
      const historyUrl = server.url + "/api/history";
      const initial = await (await fetch(historyUrl)).json() as { jobs: unknown[] };
      expect(initial.jobs).toHaveLength(0);
      const ids: string[] = [];
      const create = async () => {
        const started = await fetch(server.url + "/api/scans", {
          method: "POST", headers: { Origin: server.url, "X-TVDoctor-CSRF": csrf,
            "Content-Type": "application/json" },
          body: JSON.stringify({ url: `http://127.0.0.1:4173/${leaked}`,
            type: "navigation", input: "keyboard", mode: "quick", recordVideo: false }),
        });
        expect(started.status).toBe(202);
        const accepted = await started.json() as { id: string };
        ids.push(accepted.id);
        for (let i = 0; i < 40; i += 1) {
          const current = await (await fetch(server.url + "/api/status")).json() as { state: string };
          if (current.state === "completed") return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Mock scan did not finish");
      };
      for (let i = 0; i < 11; i += 1) await create();
      const response = await fetch(historyUrl);
      expect(response.status).toBe(200);
      const history = await response.json() as {
        schemaVersion: string;
        jobs: { id: string; state: string; type: string; startedAt: string }[];
      };
      expect(history.schemaVersion).toBe("tvdoctor.local-history/v1");
      expect(history.jobs).toHaveLength(10);
      expect(history.jobs.map((job) => job.id)).toEqual(ids.slice(1).reverse());
      expect(history.jobs.every((job) => job.state === "completed"
        && job.type === "navigation" && Number.isFinite(Date.parse(job.startedAt)))).toBe(true);
      const prior = await fetch(`${server.url}/api/jobs/${ids[1]}`);
      expect(prior.status).toBe(200);
      expect(await prior.json()).toMatchObject({ id: ids[1], state: "completed",
        issueCount: 2, highestSeverity: "high" });
      expect((await fetch(`${server.url}/api/jobs/${ids[0]}`)).status).toBe(404);
      expect((await fetch(`${server.url}/api/jobs/not-a-uuid`)).status).toBe(404);
      expect((await fetch(`${server.url}/api/jobs/../../private.json`)).status).toBe(404);
      const allPublic = JSON.stringify(history) + JSON.stringify(await (await fetch(
        `${server.url}/api/jobs/${ids[10]}`)).json());
      expect(allPublic).not.toContain(leaked);
      expect(allPublic).not.toContain(root);
      expect(allPublic).not.toContain("http://127.0.0.1:4173/");
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
