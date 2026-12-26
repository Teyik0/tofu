import childProcess from "node:child_process";

// µTP must run in the torrent worker, without starting an auxiliary runtime process.
const reject = () => {
  throw new Error("The torrent transport must not start runtime processes");
};
for (const method of [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]) {
  Reflect.set(childProcess, method, reject);
}
Reflect.set(Bun, "spawn", reject);
Reflect.set(Bun, "spawnSync", reject);
