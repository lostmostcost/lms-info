import { readFile } from "node:fs/promises";
import { snapshotSchema } from "../src/campus.mjs";

async function publish() {
  const [file, endpoint = "http://127.0.0.1:8787", expected] = process.argv.slice(2);
  const key = process.env.IMPORT_KEY;
  if (!file || !/^[a-f0-9]{64}$/.test(key ?? "")) {
    throw new Error("Usage: set IMPORT_KEY, then run pnpm snapshot:import <snapshot.json> [origin] [expectedRevision].");
  }
  const origin = new URL(endpoint);
  if (origin.origin !== endpoint || (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname)))) {
    throw new Error("Use an HTTPS service origin or loopback development origin.");
  }
  const raw = JSON.parse(await readFile(file, "utf8"));
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid fields: " + parsed.error.issues.map((item) => item.path.join(".")).join(", "));
  const url = new URL("/v1/snapshot", origin);
  const headers = { Authorization: "Bearer " + key };
  if (expected === undefined) {
    const current = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!current.ok) throw new Error("Could not check the current revision (HTTP " + current.status + ").");
    const { revision } = await current.json();
    console.log("Current revision " + revision + ". Re-run with the explicit origin and revision to publish.");
    return;
  }
  if (!/^(0|[1-9]\d*)$/.test(expected) || !Number.isSafeInteger(Number(expected))) throw new Error("Invalid expected revision.");
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json", "If-Match": '"' + expected + '"' },
    body: JSON.stringify(parsed.data),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Publication was rejected (HTTP " + response.status + "). Check the revision and snapshot coverage.");
  const result = await response.json();
  console.log(result.status + " (revision " + result.revision + ")");
}

try { await publish(); }
catch (error) {
  console.error(error instanceof SyntaxError ? "The snapshot file is not valid JSON." : error.message);
  process.exitCode = 1;
}
