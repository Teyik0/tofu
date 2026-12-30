const path = "tests/helpers/servers/deferred-flush.ts";
const source = await Bun.file(path).text();
const from = "        async request_read_fence(";
if (!source.includes(from)) throw new Error("The fixture changed");
await Bun.write(path, source.replace(from, () => `        async reserve_range(...args: Parameters<typeof engine.reserve_range>) {
          const reserved = await engine.reserve_range(...args);
          if (reserved.error) {
            writeFileSync(join(directory, \`\${Date.now()}-\${reserved.error.code}.unreserved\`), "");
          }
          return reserved;
        },
${from}`));
