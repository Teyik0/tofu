import * as v from "valibot";

// Preserve Elysia's decimal input coercion without accepting whitespace or hex notation.
export const integerInput = v.union([
  v.number(),
  v.pipe(v.string(), v.regex(/^[+-]?\d+$/u), v.toNumber()),
]);

export const numericInput = v.union([
  v.number(),
  v.pipe(v.string(), v.regex(/^[+-]?\d+(?:\.\d+)?$/u), v.toNumber()),
]);
