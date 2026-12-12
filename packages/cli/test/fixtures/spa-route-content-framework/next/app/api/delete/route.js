/* global process, Response */
import { appendFile } from "node:fs/promises";

// A server-side tripwire; an accidental unsafe GET must be visible to the test.
export async function GET() {
  const file = process.env.TVDOCTOR_SPA_FRAMEWORK_UNSAFE_LOG;
  if (typeof file === "string" && file !== "") await appendFile(file, "UNSAFE_GET_REACHED\n");
  return Response.json({ rejected: true }, { status: 405 });
}
