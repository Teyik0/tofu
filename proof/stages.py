import sys
# Runner only: prints how long each stage of one playback read takes.
root=sys.argv[1]+'/src/api/modules/torrents/helpers/'
def sub(name,pairs):
    s=open(root+name).read()
    for a,b in pairs:
        assert s.count(a)==1,(name,a,s.count(a))
        s=s.replace(a,b)
    open(root+name,'w').write(s)
sub('file-reads.ts',[
('import { once } from "node:events";\n','import { once } from "node:events";\nimport { appendFileSync } from "node:fs";\n'),
("  while (missing()) {\n","  const t0 = performance.now();\n  while (missing()) {\n"),
("  // Each request waits for its own physical cache fence before reading the filesystem.\n","  const t1 = performance.now();\n"),
("  const identity = yield* Effect.tryPromise({\n    catch: (cause) => cause,\n    try: () => exactLstat(path),\n  });\n",
"  const t2 = performance.now();\n  const identity = yield* Effect.tryPromise({\n    catch: (cause) => cause,\n    try: () => exactLstat(path),\n  });\n  appendFileSync('/tmp/stages.log', `STAGE pieces ${(t1 - t0).toFixed(0)} flush ${(t2 - t1).toFixed(0)} lstat ${(performance.now() - t2).toFixed(0)} ms\\n`);\n"),
])
sub('native.ts',[
('import { existsSync } from "node:fs";','import { appendFileSync, existsSync } from "node:fs";'),
("    const token = request === undefined ? null : await this.reservations.get(request);\n",
 "    const s0 = performance.now();\n    const token = request === undefined ? null : await this.reservations.get(request);\n    const s1 = performance.now();\n"),
("    await this.awaitFence(handle, fence.data.ticket, signal);\n",
 """    const s2 = performance.now();
    const have = () => this.pieces.filter((piece) => piece === null).length;
    const before = have();
    const trace: string[] = [];
    let last = "";
    const look = setInterval(async () => {
      const seen = await this.client.engine.torrent_status(handle);
      const now = seen.error ? `error ${JSON.stringify(seen.error)}` : `${seen.data.num_peers} peers, ${seen.data.pieces_verified} pieces, ${Math.round(Number(seen.data.total_download_bytes) / 1024)} KiB`;
      if (now !== last) { last = now; trace.push(`${((performance.now() - s2) / 1000).toFixed(1)}s ${now}`); }
    }, 250);
    try {
      await this.awaitFence(handle, fence.data.ticket, signal);
    } finally {
      clearInterval(look);
    }
    appendFileSync("/tmp/stages.log", `FLUSH reserve ${(s1 - s0).toFixed(0)} request ${(s2 - s1).toFixed(0)} ready ${(performance.now() - s2).toFixed(0)} ms, pieces ${before} -> ${have()} | ${trace.join(", ")}\\n`);
"""),
])
