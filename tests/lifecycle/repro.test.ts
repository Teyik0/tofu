import { test } from "bun:test";
import { application } from "../helpers/app";
import { versionedPeer } from "../helpers/hybrid-peer";
const log = (...a: unknown[]) => console.log("REUSE", ...a.map((x) => typeof x === "string" ? x : JSON.stringify(x)));
const short = (t: any) => t && ({ status: t.status, progress: t.progress, error: t.error, issue: t.storageIssue?.kind, name: t.name, length: t.length, received: t.received, files: t.files?.map((f: any) => [f.index, f.path ?? f.name, f.length, f.progress]) });
const many = { "a.bin": 40_000, "b/c.bin": 70_000, "d.bin": 16_384, "e.txt": 5, "z.bin": 100_000 };
const cases: [string, any, any, any, (s: any) => string | File][] = [
  ["hybrid folder file", "hybrid", many, {}, (s) => s.file],
  ["hybrid folder magnet both", "hybrid", many, {}, (s) => s.magnet],
  ["hybrid folder magnet v1 hash", "hybrid", many, {}, (s) => s.magnet.replace(/&xt=urn:btmh:1220[0-9a-f]+/, "")],
  ["hybrid single file", "hybrid", { "Film.mkv": 100_000 }, { single: true }, (s) => s.file],
  ["hybrid single magnet", "hybrid", { "Film.mkv": 100_000 }, { single: true }, (s) => s.magnet],
  ["hybrid small file", "hybrid", { "a.txt": 5_000 }, {}, (s) => s.file],
  ["v2 file", "v2", many, {}, (s) => s.file],
  ["v2 magnet", "v2", many, {}, (s) => s.magnet.replace(/xt=urn:btih:[0-9a-f]+&/, "")],
  ["v1 folder file", "v1", many, {}, (s) => s.file],
  ["v1 folder magnet", "v1", many, {}, (s) => s.magnet.replace(/&xt=urn:btmh:1220[0-9a-f]+/, "")],
];
for (const [name, version, sizes, options, pick] of cases) test(name, async () => {
  await using source = await versionedPeer(version, sizes, options);
  await using app = await application();
  let server = await app.start();
  const input = pick(source);
  const added: any = typeof input === "string"
    ? await server.client.torrents.post({ paused: false, source: input })
    : await server.client.torrents.file.post({ file: input, paused: "false" });
  log(name, "ADD", added.status, added.error?.value ?? added.data);
  if (added.error) return;
  const id = added.data.id;
  const peers = await server.client.torrents({ id }).peers.post({ peer: source.address });
  const settle = async () => { let t: any; for (let i = 0; i < 60; i++) { t = (await server.client.torrents({ id }).get()).data; if (t?.status === "seeding" || t?.error || t?.storageIssue) break; await Bun.sleep(250); } return t; };
  log(name, "PEER", peers.status, "AFTER", short(await settle()));
  await Bun.sleep(12_000);
  log(name, "LATER", short((await server.client.torrents({ id }).get()).data));
  await server.stop();
  server = await app.start();
  log(name, "RESTART", short(await settle()));
}, 90_000);
