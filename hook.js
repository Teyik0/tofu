// Loaded in the installed app through BUN_OPTIONS: notes the window's own session, changes nothing.
const { appendFileSync } = require("node:fs");
const log = (line) => appendFileSync(process.env.TOFU_PROBE_SESSION, `${JSON.stringify(line)}\n`);
log({ loaded: Bun.isMainThread, pid: process.pid });
const Original = globalThis.Worker;
globalThis.Worker = class extends Original {
  constructor(url, options) {
    super(url, { ...options, preload: [__filename, ...[options?.preload ?? []].flat()] });
  }
};
const get = Headers.prototype.get;
let noted = "";
Headers.prototype.get = function (name) {
  const value = get.call(this, name);
  if (String(name).toLowerCase() === "cookie" && value?.includes("furin_desktop_") && value !== noted) {
    noted = value;
    log({ cookie: value, host: get.call(this, "host"), pid: process.pid });
  }
  return value;
};
