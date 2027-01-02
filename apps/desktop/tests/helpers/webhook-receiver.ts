export function webhookReceiver() {
  const state: {
    answers: (number | "hang")[];
    deliveries: { body: unknown; contentType: string | null }[];
  } = { answers: [], deliveries: [] };
  const released = Promise.withResolvers<void>();
  const server = Bun.serve({
    async fetch(request) {
      state.deliveries.push({
        body: await request.json(),
        contentType: request.headers.get("content-type"),
      });
      const answer = state.answers.shift() ?? 204;
      if (answer === "hang") {
        await released.promise;
        return new Response(null, { status: 204 });
      }
      return new Response(null, { headers: { location: "/moved" }, status: answer });
    },
    hostname: "127.0.0.1",
    idleTimeout: 60,
    port: 0,
  });
  return {
    state,
    url: `${server.url.origin}/hook?token=private-webhook-token`,
    async [Symbol.asyncDispose]() {
      released.resolve();
      await server.stop(true);
    },
  };
}
