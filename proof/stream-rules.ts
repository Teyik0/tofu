const reads = "src/api/modules/torrents/helpers/file-reads.ts";
const call = "const release = torrent.reserveRange(file, start, end);";
const exists = "    if (!(await Bun.file(path).exists())) {\n      return problem(404, { detail: `The downloaded file";
const rules: Record<string, { from: string; to: string; test: string }> = {
  "required range includes the read-ahead": {
    from: call,
    test: "a player waits only for the bytes",
    to: "const release = torrent.reserveRange(file, start, Math.min(end + 16 * 1024 * 1024, file.length - 1));",
  },
  "reservation in the file of the first piece": {
    from: call,
    test: "a player waits only for the bytes",
    to: `const from = first * torrent.pieceLength;
    const owner = torrent.files.find((item) => item.offset <= from && from < item.offset + item.length) ?? file;
    const release = owner === file ? torrent.reserveRange(file, start, end) : torrent.reserveRange(owner, from - owner.offset, owner.length - 1);`,
  },
  "a new request releases the previous one": {
    from: call,
    test: "two players of one file",
    to: `${call}\n    keepReadAhead(id, index, release);`,
  },
  "a finished file waits for every reservation": {
    from: exists,
    test: "a player waits only for the bytes",
    to: `    const t: any = entry.torrent;
    if (t?.ready) {
      for (const reserved of [...t.reservations.values()]) {
        const token = await reserved;
        if (token === null) continue;
        const fence = await t.client.engine.request_read_fence(t.handle, token);
        if (fence.data) await t.awaitFence(t.handle, fence.data.ticket, AbortSignal.timeout(60_000));
      }
    }
${exists}`,
  },
};
const run = (test: string) => {
  const started = Date.now();
  const done = Bun.spawnSync(["bun", "test", "--timeout", "120000", "tests/torrents/streaming.test.ts", "-t", test], { stderr: "pipe", stdout: "pipe" });
  const output = done.stderr.toString() + done.stdout.toString();
  return { green: done.exitCode === 0, output, seconds: Math.round((Date.now() - started) / 1000) };
};
const source = await Bun.file(reads).text();
let wrong = 0;
for (const [name, rule] of Object.entries(rules)) {
  if (source.split(rule.from).length !== 2) throw new Error(`No single match: ${name}`);
  await Bun.write(reads, source.replace(rule.from, () => rule.to));
  const { green, output, seconds } = run(rule.test);
  if (green) wrong += 1;
  console.log(`RULE ${green ? "NOT DETECTED" : "red"} ${seconds}s: ${name}`);
  console.log(output.split("\n").filter((line) => /error:|Expected|Received|streaming.test.ts:\d|\((pass|fail)\)/.test(line)).slice(0, 8).join("\n"));
}
await Bun.write(reads, source);
process.exit(wrong);
