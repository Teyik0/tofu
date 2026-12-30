import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { openDatabase } from "../helpers/database";
const count = Number(process.env.LARGE ?? "5000");
const diagPath = process.env.DIAG ?? "/tmp/none";
async function diag(label: string, since: number) {
  const file = Bun.file(diagPath);
  const lines = ((await file.exists()) ? await file.text() : "").split("\n").filter(Boolean).slice(since);
  console.log("PAD", label, "early ready", lines.length);
  const kinds = Map.groupBy(lines, (l) => { const { at, name, handle, ...rest } = JSON.parse(l); return JSON.stringify(rest); });
  for (const [kind, list] of [...kinds].slice(0, 5)) console.log("PAD", list.length, kind.slice(0, 800));
  return since + lines.length;
}
test("large start", async () => {
  console.log("PAD open files", Bun.spawnSync(["sh", "-c", "ulimit -n"]).stdout.toString().trim());
  await using app = await application();
  await completedLibrary(app, Array.from({ length: count }, smallFile), { verified: true });
  let seen = 0;
  let marked: string | undefined;
  for (let round = 1; round <= 3; round += 1) {
    const server = await app.start();
    const began = performance.now();
    let last = "";
    for (let step = 0; step < 18; step += 1) {
      await Bun.sleep(10_000);
      const rows = success(await server.client.state.get()).torrents;
      const kinds = [...Map.groupBy(rows, (r) => `${r.status}${r.waitingToSeed ? "+waiting" : ""}${r.error ? " error" : ""}`)].map(([k, v]) => `${k} ${v.length}`).sort().join(", ");
      if (kinds !== last) console.log("PAD round", round, Math.round((performance.now() - began) / 1000), "s", kinds);
      last = kinds;
      marked = rows.find((r) => r.error)?.id ?? marked;
    }
    const errors = Map.groupBy(success(await server.client.state.get()).torrents.filter((r) => r.error), (r) => r.error);
    for (const [error, list] of errors) console.log("PAD round", round, "error", list.length, error);
    if (round === 3 && marked) {
      const detail = success(await server.client.torrents({ id: marked }).get());
      console.log("PAD marked", JSON.stringify({ error: detail.error, issue: detail.storageIssue, files: detail.files, status: detail.status }));
      const verified = await server.client.torrents({ id: marked }).verify.post({});
      console.log("PAD verify", verified.status);
      const after = success(await server.client.torrents({ id: marked }).get());
      console.log("PAD after verify", JSON.stringify({ error: after.error, issue: after.storageIssue, progress: after.progress, status: after.status }));
    }
    const output = await server.stop();
    console.log("PAD stop output", String(output ?? "").match(/EMFILE|ProcessFd\w+|SystemFd\w+|[Tt]imeout\w*/g)?.length ?? 0);
    seen = await diag(`round ${round}`, seen);
    if (marked) {
      using database = openDatabase(app.directory);
      const row = database.query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?").get(marked);
      const value = JSON.parse(row?.value ?? "{}");
      const now = await stat(join(app.downloadPath, value.detail?.files?.[0]?.path ?? ""));
      console.log("PAD stored", JSON.stringify(value.storageFiles), JSON.stringify(value.detail?.storageIssue), "read", JSON.stringify({ dev: now.dev, ino: now.ino, mtimeMs: now.mtimeMs, size: now.size }));
    }
  }
  const server = await app.start();
  if (marked) {
    await Bun.sleep(150_000);
    const again = success(await server.client.torrents({ id: marked }).get());
    console.log("PAD after another start", JSON.stringify({ error: again.error, progress: again.progress, status: again.status }));
  }
  const logs = Bun.spawnSync(["sh", "-c", `grep -rhoE "EMFILE|ProcessFd[A-Za-z]+|too many open files" "${app.directory}" 2>/dev/null | sort | uniq -c | head`]).stdout.toString();
  console.log("PAD open file errors in logs:", logs.trim() || "none");
  await server.stop();
  expect(marked).toBeUndefined();
}, 2_400_000);
