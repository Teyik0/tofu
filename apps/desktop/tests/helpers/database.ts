import { Database } from "bun:sqlite";
import { join } from "node:path";

export function openDatabase(directory: string) {
  const database = new Database(join(directory, "state", "tofu.sqlite"));
  database.run("PRAGMA busy_timeout = 5000");
  return database;
}
