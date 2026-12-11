import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

const keys = ["READ_KEY", "IMPORT_KEY", "LMS_VAULT_KEY"].map((key) => key + "=" + randomBytes(32).toString("hex")).join("\n");
try {
  await writeFile(new URL("../.dev.vars", import.meta.url), keys + "\n", { mode: 0o600, flag: "wx" });
  console.log("Created private local development keys in .dev.vars.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Local development keys already exist.");
}
