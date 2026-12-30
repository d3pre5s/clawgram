import { readClawhubPublication } from "./release-automation.mjs";

export async function inspectAttempt(release, attemptId, token, request = fetch) {
  if (!token || !/^[a-zA-Z0-9_-]+$/.test(attemptId)) throw Error("Missing publication credentials or attempt id");
  const response = await request("https://clawhub.ai/api/v1/publish/attempts/" + attemptId, {
    headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error("ClawHub diagnostic HTTP " + response.status);
  const result = await response.json();
  if (result.name !== release.name || result.version !== release.version || result.attemptId !== attemptId)
    throw Error("Unexpected ClawHub attempt");
  const safe = text => String(text ?? "").replaceAll(token, "[redacted]").replace(/[\r\n]/g, " ").slice(0, 280);
  return { state: safe(result.publicationStatus), error: safe(result.error),
    checks: Object.fromEntries(["trufflehog","clawscan"].map(key => [key, safe(result.checks?.[key]?.status)])) };
}

export async function diagnose(version, token) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Expected a stable version");
  const release = {name:"clawgram", version};
  const state = await readClawhubPublication(release);
  console.log("Registry state", state.state);
  if (state.attemptId) console.log("Publication", JSON.stringify(await inspectAttempt(release,state.attemptId,token)));
}
