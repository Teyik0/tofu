import "@teyik0/furin/server-only";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { toJsonSchema } from "@valibot/to-json-schema";
import type { AnyElysia } from "elysia";
import { Elysia } from "elysia";
import type { GenericSchema } from "valibot";

import type { Caller } from "../../access/service";
import { callers } from "../../access/service";

interface McpTool {
  description: string;
  destructive?: boolean;
  name: string;
  readOnly?: boolean;
}

type Arguments = Record<string, unknown>;

const PATH_PARAMETER = /:(?<name>\w+)/gu;
const DOT_SEGMENTS = new Set([".", ".."]);

export const mcpToolPlugin = new Elysia({
  name: "tofu-mcp-tool",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).macro({
  mcp: (tool: McpTool) => ({ detail: { "x-mcp": tool } }),
});

function toolInput(route: AnyElysia["routes"][number], tool: McpTool) {
  const pathParameters = [...route.path.matchAll(PATH_PARAMETER)].map(({ groups }) =>
    String(groups?.name),
  );
  const locations = new Map<string, "path" | "query" | "body">(
    pathParameters.map((name) => [name, "path"]),
  );
  const properties: Arguments = Object.fromEntries(
    pathParameters.map((name) => [name, { type: "string" }]),
  );
  const required = [...pathParameters];
  for (const location of ["query", "body"] as const) {
    const schema = route.hooks[location] as GenericSchema | undefined;
    if (!schema) {
      continue;
    }
    const input = toJsonSchema(schema, { errorMode: "ignore", typeMode: "input" });
    if (input.type !== "object") {
      throw new Error(`MCP tool ${tool.name}: ${location} must be an object schema`);
    }
    for (const [name, property] of Object.entries(input.properties ?? {})) {
      if (locations.has(name)) {
        throw new Error(`MCP tool ${tool.name}: "${name}" is declared twice`);
      }
      locations.set(name, location);
      properties[name] = property;
    }
    required.push(...(input.required ?? []));
  }
  const jsonSchema = { additionalProperties: false, properties, required, type: "object" };
  const inputSchema: StandardSchemaWithJSON<Arguments> = {
    "~standard": {
      jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
      validate(value) {
        const input = value as Arguments;
        const unknown = Object.keys(input).find((name) => !locations.has(name));
        if (unknown !== undefined) {
          return { issues: [{ message: `Unknown argument "${unknown}"` }] };
        }
        const invalid = pathParameters.find((name) => {
          const parameter = input[name];
          return typeof parameter !== "string" || !parameter || DOT_SEGMENTS.has(parameter);
        });
        return invalid === undefined
          ? { value: input }
          : { issues: [{ message: `Invalid argument "${invalid}"` }] };
      },
      vendor: "tofu",
      version: 1,
    },
  };
  return { inputSchema, locations };
}

function routeTool(app: AnyElysia, route: AnyElysia["routes"][number], tool: McpTool) {
  const { inputSchema, locations } = toolInput(route, tool);
  const readOnly = route.method === "GET" || tool.readOnly === true;
  return {
    annotations: {
      destructiveHint: !readOnly && (route.method === "DELETE" || tool.destructive === true),
      readOnlyHint: readOnly,
    },
    call(input: Arguments, caller: Caller) {
      const url = new URL(
        route.path.replace(PATH_PARAMETER, (_, name: string) =>
          encodeURIComponent(String(input[name])),
        ),
        caller.origin,
      );
      const body: Arguments = {};
      for (const [name, value] of Object.entries(input)) {
        const location = locations.get(name);
        if (location === "query") {
          url.searchParams.set(name, String(value));
        } else if (location === "body") {
          body[name] = value;
        }
      }
      const request = new Request(url, {
        method: route.method,
        ...(route.hooks.body && {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }),
      });
      callers.set(request, caller);
      // biome-ignore lint/plugin: A tool call re-enters the API as its assistant, so each route keeps its own validation and access checks; the shared client has no caller.
      return app.handle(request);
    },
    description: tool.description,
    inputSchema,
    name: tool.name,
  };
}

export function routeTools(app: AnyElysia) {
  const tools = app.routes.flatMap((route) => {
    const tool = (route.hooks.detail as { "x-mcp"?: McpTool } | undefined)?.["x-mcp"];
    return tool ? [routeTool(app, route, tool)] : [];
  });
  if (new Set(tools.map(({ name }) => name)).size !== tools.length) {
    throw new Error("Two MCP tools share a name");
  }
  return tools;
}
