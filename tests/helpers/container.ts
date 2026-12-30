import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import type { application } from "./app";
import { sessionCookie, success } from "./assert";
import { waitFor } from "./poll";

export const containerServer = "tests/helpers/servers/container-server.ts";

const CODE = /[0-9A-Z]{5}-[0-9A-Z]{5}/gu;

export function redemption(code: string, label = "Owner's browser") {
  return {
    code,
    kind: "browser" as const,
    label,
    nonce: crypto.randomUUID().replaceAll("-", ""),
  };
}

export async function pairWith(url: string, code: string, label?: string) {
  const answer = await treaty<Api>(url).api.auth.pair.post(redemption(code, label), {
    headers: { origin: url },
  });
  const paired = success(answer);
  if (!("device" in paired)) {
    throw new Error("The code was not redeemed");
  }
  const cookie = sessionCookie(answer.response);
  return {
    client: treaty<Api>(url, { headers: { cookie, origin: url } }).api,
    cookie,
    device: paired.device,
    setCookie: answer.response.headers.get("set-cookie") ?? "",
  };
}

export function container(app: Awaited<ReturnType<typeof application>>) {
  const file = join(app.directory, "printed.txt");
  const printed = async () => (existsSync(file) ? await readFile(file, "utf8") : "");
  const codes = async () => (await printed()).match(CODE) ?? [];
  return {
    codes,
    async nextCode(count: number) {
      const found = await waitFor(codes, (list) => list.length >= count);
      return found[count - 1] ?? "";
    },
    printed,
    start: (env: Record<string, string> = {}) =>
      app.start({ env: { TOFU_CONTAINER: "1", ...env } }),
  };
}
