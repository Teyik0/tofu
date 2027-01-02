import "@teyik0/furin/server-only";
import { Context } from "effect";
import { Elysia, ElysiaStatus, problem } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { rank } from "./helpers/grants";
import type { SessionKind } from "./model";
import type { AccessService, Caller } from "./service";
import { callers } from "./service";
import { Access } from "./services/access";

type Member = Exclude<Caller, { kind: "anonymous" }>;

function member(request: Request, access: AccessService) {
  const caller = callers.get(request);
  if (!caller) {
    return problem(403, { detail: "This endpoint is not available during server rendering" });
  }
  if (caller.kind === "anonymous") {
    return problem(401, { detail: "Sign in to this server" });
  }
  if (!("device" in caller)) {
    return caller;
  }
  return access.current(caller) ?? problem(401, { detail: "Your access to this server ended" });
}

function atLeast(caller: Member, role: "management" | "administration") {
  return caller.kind === "owner" || rank(caller.device.role) >= rank(role);
}

/**
 * Route-level authorization. Each macro authenticates the caller established by network
 * admission and fails with a literal 401 or 403 that Eden types preserve. Only `playback`
 * admits in-process dispatch, so server rendering can read Playback-safe data and nothing else.
 */
export const accessPlugin = new Elysia({
  name: "tofu-access",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(databasePlugin)
  .decorate(Context.get(services, Access))
  .macro({
    administration: {
      derive({ access, request }) {
        const caller = member(request, access);
        if (caller instanceof ElysiaStatus) {
          return caller;
        }
        if (!atLeast(caller, "administration")) {
          return problem(403, { detail: "This requires Administration access to this server" });
        }
        return { caller };
      },
    },
    management: {
      derive({ access, request }) {
        const caller = member(request, access);
        if (caller instanceof ElysiaStatus) {
          return caller;
        }
        if (!atLeast(caller, "management")) {
          return problem(403, { detail: "This requires Management access to this server" });
        }
        return { caller };
      },
    },
    owner: {
      derive({ access, request }) {
        const caller = member(request, access);
        if (caller instanceof ElysiaStatus) {
          return caller;
        }
        if (caller.kind !== "owner") {
          return problem(403, { detail: "Change this on the server itself" });
        }
        return { caller };
      },
    },
    personal: {
      derive({ access, request }) {
        const caller = member(request, access);
        if (caller instanceof ElysiaStatus) {
          return caller;
        }
        return { caller };
      },
    },
    playback: {
      derive({ access, request }) {
        const caller = callers.has(request)
          ? member(request, access)
          : ({ kind: "in-process" } as const);
        if (caller instanceof ElysiaStatus) {
          return caller;
        }
        return { caller };
      },
    },
    session: (kind: SessionKind) => ({
      derive({ access, request }) {
        const caller = member(request, access);
        if (caller instanceof ElysiaStatus) {
          return caller;
        }
        if (caller.kind !== "device" || caller.session.kind !== kind) {
          return problem(401, { detail: "Use a connection created for this endpoint" });
        }
        return { caller };
      },
    }),
    public: {
      derive({ request }) {
        return { caller: callers.get(request) ?? ({ kind: "in-process" } as const) };
      },
    },
  });
