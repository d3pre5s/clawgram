#!/usr/bin/env node
// Invoked by the ClawHub CI job, from the checked-out release directory.
import { diagnose } from "./clawhub-status.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ensureNpmRelease, ensureClawhubRelease, retryClawhub } from "./release-automation.mjs";

const token = process.env.CLAWHUB_TOKEN;
const dryRun = process.argv.includes("--dry-run");
const redact = (text) => token ? text.replaceAll(token, "[REDACTED]") : text;

async function clawhub(args, options = {}) {
  const run = () => {
    try {
      return execFileSync("clawhub", args, { encoding: "utf8", stdio: "pipe", timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
    } catch (error) {
      // execFileSync's default error message includes argv (the login token).
      throw new Error(redact(`${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim()) || "ClawHub command failed without diagnostics.");
    }
  };
  return options.once ? run() : retryClawhub(run, options);
}

try {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const tag = `v${pkg.version}`;
  if (pkg.name !== "clawgram" || !/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error("Expected a stable clawgram version.");
  if (!dryRun && process.env.RELEASE_REF !== tag) throw new Error("Release tag/version mismatch.");
  if (!dryRun) await ensureNpmRelease({ name: pkg.name, version: pkg.version, commit }, { recovery: true });

  const publish = async () => {
    if (!token) throw new Error("CLAWHUB_TOKEN is required for ClawHub publication.");
    await clawhub(["login", "--token", token], { readOnly: true });
    const args = ["package", "publish", ".", "--family", "code-plugin", "--version", pkg.version,
      "--source-repo", "d3pre5s/clawgram", "--source-ref", tag, "--source-commit", commit];
    if (dryRun) args.push("--dry-run");
    args.push("--json");
    const result = JSON.parse(await clawhub(args, { readOnly: dryRun, once: !dryRun }));
    console.log(redact(JSON.stringify(result, null, 2)));
    if (!dryRun && !["published", "pending"].includes(result.publicationStatus)) throw new Error("ClawHub did not confirm definitive publication.");
  };
  if (dryRun) await publish();
  else await ensureClawhubRelease({ name: pkg.name, version: pkg.version, commit }, { publish });
} catch (error) {
  console.error(redact(error.message));
  if (error.cause) console.error(redact(error.cause.message));
  if (!dryRun && token) {
    try { await diagnose(JSON.parse(readFileSync("package.json","utf8")).version,token); }
    catch (failure) { console.error(redact(failure.message)); }
  }
  process.exitCode = 1;
}
