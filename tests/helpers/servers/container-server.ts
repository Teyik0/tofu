import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";

const printed = join(process.argv[3] ?? "", "printed.txt");
const write = process.stdout.write.bind(process.stdout);
Object.assign(process.stdout, {
  write(text: string) {
    appendFileSync(printed, text);
    return write(text);
  },
});

const { default: app } = await import("../../../src/server");

app.listen({ hostname: "127.0.0.1", port: instance.port });

process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
