import { join } from "node:path";

const api = "src/api/modules/";
const access = "tests/transmission-rpc/access.test.ts";
const downloads = "tests/transmission-rpc/downloads.test.ts";
type Rule = { on?: string; name: string; file: string; edits: [string, string][]; test: string; only: string };
const rules: Rule[] = [
  { edits: [["holds(grants, requested)", "true"]], file: `${api}access/services/devices.ts`, name: "creator's own permissions", only: "only its creator", test: access },
  { edits: [["idleExpiresAt: Number.MAX_SAFE_INTEGER", "idleExpiresAt: Date.now() + SESSION_IDLE"]], file: `${api}access/service.ts`, name: "no expiry when issued", only: "after months", test: access },
  { edits: [['row.session.kind === "rpc"\n', 'row.session.kind === "link"\n']], file: `${api}access/service.ts`, name: "no expiry when used", only: "after months", test: access },
  { edits: [["{ management: true, noStore", "{ noStore"], ["{ management: true, noStore", "{ noStore"]], file: `${api}transmission-rpc/index.ts`, name: "Management role", only: "only its creator", test: access },
  { edits: [["if (deleteFiles && caller.kind", "if (false && caller.kind"]], file: `${api}transmission-rpc/service.ts`, name: "delete permission", only: "only its creator", test: access },
  { edits: [["v.maxLength(11_184_812", "v.maxLength(99_999_999"]], file: `${api}transmission-rpc/model.ts`, name: "metainfo size limit", only: "refused unknown methods", test: downloads },
  { edits: [["serviceRpcFailures.limited(client", 'serviceRpcFailures.limited("all"'], ["serviceRpcFailures.record(client", 'serviceRpcFailures.record("all"']], file: `${api}access/service.ts`, name: "limit per client", only: "repeated wrong", test: access },
  { edits: [["const authenticated = credentials ?", "const authenticated = credentials && !serviceRpcFailures.limited(client, now) ?"]], file: `${api}access/service.ts`, name: "password before the limit", only: "repeated wrong", test: access },
  { edits: [[', session: "rpc"', ""], [', session: "rpc"', ""]], file: `${api}transmission-rpc/index.ts`, name: "RPC session, no credentials", only: "admits only its own", test: access },
  { edits: [[', session: "rpc"', ""], [', session: "rpc"', ""]], file: `${api}transmission-rpc/index.ts`, name: "RPC session, paired browser", only: "through its enabled address", test: access },
  { edits: [['session: "mcp"', "personal: true"]], file: `${api}mcp/index.ts`, name: "MCP session", only: "whatever its path", test: "tests/remote/assistants.test.ts" },
  { edits: [["chosen ?? plannedDestination(", "chosen ?? destinationForPath("]], file: `${api}torrents/helpers/add.ts`, name: "refused add, interface", only: "creates no destination", test: "tests/torrents/ownership.test.ts" },
  { edits: [["chosen ?? plannedDestination(", "chosen ?? destinationForPath("]], file: `${api}torrents/helpers/add.ts`, name: "refused add, RPC", only: "neither sees nor changes", test: downloads },
  { edits: [["foldedPath(destination.downloadPath) === key", "destination.downloadPath === downloadPath"]], file: `${api}torrents/helpers/persistence.ts`, name: "one destination per folder", on: "win32", only: "creates no destination", test: "tests/torrents/ownership.test.ts" },
  { edits: [["if (receipt?.completedAt && ", "if (!(added instanceof ElysiaStatus) && receipt?.completedAt && "]], file: `${api}transmission-rpc/service.ts`, name: "failed start keeps its owner", only: "before its start failed", test: downloads },
  { edits: [["if (receipt?.completedAt && ", "if ("], ["addedAt <= receipt.completedAt", "true"]], file: `${api}transmission-rpc/service.ts`, name: "a user's torrent is never taken", only: "neither sees nor changes", test: downloads },
  { edits: [["(reached || !stopped) ? 1 : 2", "true ? 1 : 2"]], file: `${api}transmission-rpc/helpers/torrent.ts`, name: "paused by hand", only: "at rest in its final folder", test: downloads },
  { edits: [['torrent.files.some((file) => file.priority !== "skip") &&', ""]], file: `${api}transmission-rpc/helpers/torrent.ts`, name: "every file skipped", only: "at rest in its final folder", test: downloads },
  { edits: [['    logOperation("error", {\n      component: "transmission-rpc"', '    throw attempted.failure;\n    logOperation("error", {\n      component: "transmission-rpc"']], file: `${api}transmission-rpc/service.ts`, name: "disk error during removal", only: "the disk refuses", test: downloads },
  { edits: [["const changed = entry && (yield* run(entry));", "const changed = yield* run(entry as Entry);"]], file: `${api}transmission-rpc/service.ts`, name: "ownership before each change, duplicate ids", only: "seeded to its limit and removed with its data", test: downloads },
  { edits: [["    .run();\n\n  const attempt", ";\n\n  const attempt"]], file: `${api}transmission-rpc/service.ts`, name: "old ownership rows", only: "neither sees nor changes", test: downloads },
  { edits: [["if (torrent.finalPath)", "if (false)"], ["if (torrent.moveError)", "if (false)"]], file: `${api}transmission-rpc/helpers/torrent.ts`, name: "incomplete folder", only: "left the incomplete folder", test: downloads },
  { edits: [["return replaced.success ?", "return false ?"]], file: `${api}torrents/helpers/storage-paths.ts`, name: "replaced file", only: "a file the user replaced", test: downloads },
  { edits: [["target.startsWith(", "false && target.startsWith("]], file: `${api}destinations/services/storage-roots.ts`, name: "UNC before any file system call", on: "win32", only: "without contacting it", test: downloads },
  { edits: [["try: () => parseMetainfo(source)", 'try: async () => (await import("parse-torrent")).default(source)']], file: `${api}transmission-rpc/service.ts`, name: "same torrent parser", only: "a hybrid torrent is accepted", test: downloads },
];

async function run(files: string[], only?: string) {
  const child = Bun.spawn(["bun", "test", "--isolate", "--timeout", "60000", ...files, ...(only ? ["-t", only] : [])], { stderr: "pipe", stdout: "pipe" });
  const [out, err, code] = [await new Response(child.stdout).text(), await new Response(child.stderr).text(), await child.exited];
  return { code, text: out + err };
}

if (process.argv.includes("--dry")) {
  for (const rule of rules) {
    let source = await Bun.file(rule.file).text();
    for (const [from, to] of rule.edits) {
      if (!source.includes(from)) throw new Error(`${rule.name}: "${from}" not found`);
      source = source.replace(from, () => to);
    }
    if (!(await Bun.file(rule.test).text()).includes(rule.only)) throw new Error(`${rule.name}: no test "${rule.only}"`);
  }
  console.log(`${rules.length} rules match`);
  process.exit(0);
}

const wide = process.platform === "linux" ? ["tests/library/bulk.test.ts", "tests/remote", "tests/torrents/incomplete-folder.test.ts", "tests/torrents/hybrid.test.ts"] : [];
const base = await run([access, downloads, "tests/torrents/ownership.test.ts", ...wide]);
console.log(base.text.split("\n").filter((line) => /\((pass|fail|skip)\)|^ *\d+ (pass|fail|skip)|error:|Expected|Received/.test(line)).join("\n"));
let bad = base.code ? 1 : 0;
console.log(base.code ? "BASELINE FAILED" : "BASELINE PASSED");
if (base.code) console.log(base.text.slice(-15_000));
for (const rule of rules) {
  if (rule.on ? rule.on !== process.platform : process.platform !== "linux") continue;
  const path = join(process.cwd(), rule.file);
  const original = await Bun.file(path).text();
  let source = original;
  for (const [from, to] of rule.edits) source = source.replace(from, () => to);
  await Bun.write(path, source);
  const { code, text } = await run([rule.test], rule.only);
  await Bun.write(path, original);
  const failed = code !== 0 && /\(fail\)/.test(text);
  const started = !/Application startup failed/.test(text);
  if (!(failed && started)) { bad += 1; console.log(text.slice(-3000)); }
  console.log(failed && started ? "OK  fails without:" : "BAD still passes or does not start without:", rule.name, "|", text.split("\n").find((line) => line.startsWith("error:")) ?? "");
}
process.exit(bad ? 1 : 0);
