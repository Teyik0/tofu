// Runs inside the packaged Bun: the packaged server and engine, without the window.
import { pathToFileURL } from "node:url";
const [entry, port] = process.argv.slice(2);
const { default: app } = await import(pathToFileURL(entry).href);
app.listen({ port: Number(port) });
for await (const _ of Bun.stdin.stream()) {
  await app.stop(true);
  process.exit(0);
}
