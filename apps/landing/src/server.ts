import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";

const app = new Elysia().use(await furin({ pagesDir: "./src/pages", style: "tanstack" }));

export const port = Number(process.env.PORT ?? 3040);

if (import.meta.main) {
  app.listen(port);
  console.log(`Tofu landing: http://localhost:${port}`);
}

export default app;
