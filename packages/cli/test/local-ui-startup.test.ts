import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { serveLocalUi } from "../src/local-ui.js";

function http(port: number, path: string, options: {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
} = {}): Promise<{ readonly status: number; readonly text: string; readonly headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolveResponse, rejectResponse) => {
    const req = request({ hostname: "127.0.0.1", port, path,
      method: options.method ?? "GET", agent: false,
      headers: { Host: `127.0.0.1:${String(port)}`, ...options.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.once("end", () => resolveResponse({
        status: res.statusCode ?? 0,
        text: Buffer.concat(chunks).toString("utf8"),
        headers: res.headers,
      }));
      res.once("error", rejectResponse);
    });
    req.once("error", rejectResponse);
    req.end(options.body);
  });
}

describe("local dashboard first useful HTTP response", () => {
  it("serves ready HTML and idle API, enforces request guards, then cancels an offline scan and closes", async () => {
    let cancellationCount = 0;
    const ui = await serveLocalUi({ port: 0, async runScan({ signal }) {
      await new Promise<void>((resolveDone) => {
        if (signal.aborted) resolveDone();
        else signal.addEventListener("abort", () => resolveDone(), { once: true });
      });
      cancellationCount += 1;
      return { exitCode: 3, result: null };
    } });
    const port = Number(new URL(ui.url).port);
    try {
      expect(new URL(ui.url).hostname).toBe("127.0.0.1");
      const html = await http(port, "/");
      const api = await http(port, "/api/status");
      expect(html.status).toBe(200);
      expect(html.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(html.text).toContain("UIProof · Agent QA");
      const agentWorkflow = /<section class="agent-workflow"[^>]*>([\s\S]*?)<\/section>/u.exec(html.text);
      expect(agentWorkflow?.index).toBeLessThan(html.text.indexOf('id="scan-form"'));
      expect(agentWorkflow?.[1]).toContain("packages/cli/dist/mcp-bin.js");
      expect(agentWorkflow?.[1]).toContain("tvdoctor_scan");
      expect(agentWorkflow?.[1]).toContain("tvdoctor_verify_fix");
      expect(agentWorkflow?.[1]).toContain("original scan_id and issue_id");
      expect(agentWorkflow?.[1]).toContain('href="#scan-heading"');
      expect(api.status).toBe(200);
      expect(api.text).toBe('{"state":"idle"}');
      expect((await http(port, "/missing")).status).toBe(404);
      expect((await http(port, "/api/status", { headers: { Host: "example.test" } })).status).toBe(403);
      expect((await http(port, "/api/scans", { method: "POST" })).status).toBe(403);

      const token = /<meta name="tvdoctor-csrf" content="([A-Za-z0-9_-]+)">/u.exec(html.text)?.[1];
      expect(token).toBeDefined();
      const body = JSON.stringify({ url: "https://example.test/", input: "remote", mode: "quick" });
      const headers = {
        Origin: ui.url,
        "x-tvdoctor-csrf": token ?? "",
        "content-type": "application/json",
      };
      const started = await http(port, "/api/scans", { method: "POST", headers, body });
      expect(started.status).toBe(202);
      const job = JSON.parse(started.text) as { id: string; state: string };
      expect(job.state).toBe("running");
      expect(job.id).toMatch(/^[0-9a-f-]{36}$/u);
      const cancelled = await http(port, `/api/scans/${job.id}/cancel`, {
        method: "POST", headers: { Origin: ui.url, "x-tvdoctor-csrf": token ?? "" },
      });
      expect(cancelled.status).toBe(202);
      const status = await http(port, "/api/status");
      expect(JSON.parse(status.text)).toMatchObject({ id: job.id, state: "cancelled" });
      expect(cancellationCount).toBe(1);
    } finally {
      await ui.close();
    }
    await expect(http(port, "/api/status")).rejects.toBeDefined();
  });

  it("rejects invalid ports without binding a server", async () => {
    await expect(serveLocalUi({ port: -1, runScan: async () => ({ exitCode: 3, result: null }) }))
      .rejects.toThrow("UI port must be between 0 and 65535.");
    await expect(serveLocalUi({ port: 65536, runScan: async () => ({ exitCode: 3, result: null }) }))
      .rejects.toThrow("UI port must be between 0 and 65535.");
  });
});
