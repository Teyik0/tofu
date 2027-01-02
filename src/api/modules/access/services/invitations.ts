import { Context, Effect, Layer } from "effect";

import { AccessControl } from "../service";
import "@teyik0/furin/server-only";
import { timingSafeEqual } from "node:crypto";

import { and, eq, gt, gte, isNull, lt } from "drizzle-orm";
import { ElysiaStatus, problem } from "elysia";

import { authorizedDevices, deviceSessions, pairingInvitations } from "../../../../db/schema";
import { Database } from "../../../lib/db";
import { instance } from "../../../lib/instance";
import { attemptLimiter, clientAddress } from "../helpers/attempts";
import { deviceOf, grantsOf, holds } from "../helpers/grants";
import { CONTAINER_ISSUER, deviceGrants } from "../helpers/owners";
import { hash, randomToken } from "../helpers/tokens";
import type { DeviceKind, DeviceRole, SessionKind } from "../model";
import type { Caller, Device, Invitation } from "../service";

export class PairingInvitations extends Context.Service<
  PairingInvitations,
  Effect.Success<typeof make>
>()("tofu/invitations") {}

const PAIRING_RETRY_WINDOW = 120_000;
const MAX_CODE_ATTEMPTS = 5;
const OWNER_CODE_MINUTES = 60;
const OWNER_CODE_KEY = crypto.getRandomValues(new Uint8Array(32));
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const sessionKinds: { [Kind in DeviceKind]: SessionKind } = {
  assistant: "mcp",
  browser: "browser",
  desktop: "native",
  downloader: "rpc",
  server: "link",
};

interface InvitationInput {
  canDeleteFiles: boolean;
  expiresInMinutes: number;
  label: string;
  profileId?: string;
  role: DeviceRole;
}

interface PairingInput {
  code?: string;
  kind: DeviceKind;
  label: string;
  nonce: string;
  secret?: string;
}

function randomCode(length: number) {
  const values = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(values, (value) => CODE_ALPHABET[value % CODE_ALPHABET.length]).join("");
}

function codeDigest(code: string, issuer: string) {
  const digest =
    issuer === CONTAINER_ISSUER
      ? new Bun.CryptoHasher("sha256", OWNER_CODE_KEY).update(code).digest("hex")
      : hash(code);
  return `${code.slice(0, 3)}:${digest}`;
}

/** Crockford base32 normalization: ignores separators and accepts common look-alikes. */
function normalizeCode(code: string) {
  return code
    .toUpperCase()
    .replaceAll(/[\s-]/gu, "")
    .replaceAll("O", "0")
    .replaceAll(/[IL]/gu, "1")
    .replaceAll("U", "V");
}

/**
 * One-time invitations and their atomic redemption into a device. Grants never exceed the
 * issuer's; short codes burn after repeated failures and a global bucket limits guessing.
 */
const make = Effect.gen(function* () {
  const db = yield* Database;
  const access = yield* AccessControl;

  /** Failed attempts are limited per client so one client cannot block pairing for others. */
  const serviceFailures = attemptLimiter();

  function serviceCreate(issuer: Caller, input: InvitationInput) {
    const grants = grantsOf(issuer);
    if (!grants) {
      return problem(401, { detail: "Sign in to this server" });
    }
    if (input.canDeleteFiles && input.role === "playback") {
      return problem(400, {
        detail: "Deleting files requires Management or Administration access",
      });
    }
    if (!holds(grants, { canDeleteFiles: input.canDeleteFiles, role: input.role })) {
      return problem(403, { detail: "You can grant only permissions you hold" });
    }
    const label = input.label.trim();
    if (!label || label.length > 64) {
      return problem(400, { detail: "Enter a device name of 64 characters or fewer" });
    }
    return serviceIssue({ ...input, issuer: deviceOf(issuer)?.id ?? "owner", label });
  }
  function serviceIssue(input: InvitationInput & { issuer: string }) {
    const now = Date.now();
    const secret = randomToken(16);
    // The first three characters select the invitation; the other seven are its secret.
    const selectors = new Set(serviceActive(now).map((active) => active.codeHash.slice(0, 3)));
    let code = "";
    for (let attempt = 0; attempt < 16 && !code; attempt += 1) {
      const candidate = randomCode(10);
      if (!selectors.has(candidate.slice(0, 3))) {
        code = candidate;
      }
    }
    if (!code) {
      return problem(503, { detail: "Too many active invitations. Revoke one and try again" });
    }
    const invitation = {
      canDeleteFiles: input.canDeleteFiles,
      codeHash: codeDigest(code, input.issuer),
      createdAt: now,
      expiresAt: now + input.expiresInMinutes * 60_000,
      failedAttempts: 0,
      id: crypto.randomUUID(),
      issuer: input.issuer,
      label: input.label,
      profileId: input.profileId ?? null,
      role: input.role,
      secretHash: hash(secret),
    };
    db.insert(pairingInvitations).values(invitation).run();
    return {
      code: `${code.slice(0, 5)}-${code.slice(5)}`,
      invitation: serviceSummary({
        ...invitation,
        consumedAt: null,
        consumedBy: null,
        revokedAt: null,
      }),
      secret,
    };
  }
  function serviceActive(now: number) {
    return db
      .select()
      .from(pairingInvitations)
      .where(
        and(
          isNull(pairingInvitations.consumedAt),
          isNull(pairingInvitations.revokedAt),
          gt(pairingInvitations.expiresAt, now),
        ),
      )
      .all();
  }
  function serviceHasOwner(now: number) {
    return (
      db
        .select({ id: authorizedDevices.id })
        .from(authorizedDevices)
        .innerJoin(deviceSessions, eq(deviceSessions.deviceId, authorizedDevices.id))
        .where(
          and(
            eq(authorizedDevices.issuer, CONTAINER_ISSUER),
            isNull(authorizedDevices.revokedAt),
            gt(deviceSessions.expiresAt, now),
            gt(deviceSessions.idleExpiresAt, now),
          ),
        )
        .get() !== undefined
    );
  }
  function serviceInviteOwner({ starting }: { starting: boolean }) {
    if (!instance.container) {
      return;
    }
    const now = Date.now();
    const unused = and(
      eq(pairingInvitations.issuer, CONTAINER_ISSUER),
      isNull(pairingInvitations.consumedAt),
      isNull(pairingInvitations.revokedAt),
    );
    if (starting) {
      db.update(pairingInvitations).set({ revokedAt: now }).where(unused).run();
    }
    const offered = serviceActive(now).some(({ issuer }) => issuer === CONTAINER_ISSUER);
    if (offered || (serviceHasOwner(now) && !(starting && instance.pairAgain))) {
      return;
    }
    const issued = serviceIssue({
      canDeleteFiles: true,
      expiresInMinutes: OWNER_CODE_MINUTES,
      issuer: CONTAINER_ISSUER,
      label: "Owner",
      profileId: "owner",
      role: "administration",
    });
    if (issued instanceof ElysiaStatus) {
      process.stdout.write(`${issued.response.detail}\n`);
      return;
    }
    const step = instance.publicOrigin
      ? `Open ${instance.publicOrigin}/pair#i=${issued.secret}\nor enter the code ${issued.code} at ${instance.publicOrigin}/pair`
      : `Open http://<address of this machine>:${instance.port}/pair and enter the code ${issued.code}\nUse the published port if it is not ${instance.port}.`;
    process.stdout.write(
      `\nConnect to Tofu as its owner\n${step}\nThe code works once, for ${OWNER_CODE_MINUTES} minutes. Restart the container for a new one.\n\n`,
    );
  }
  function serviceSummary(invitation: Invitation) {
    const now = Date.now();
    let status: "active" | "used" | "expired" | "revoked" = "active";
    if (invitation.revokedAt !== null) {
      status = "revoked";
    } else if (invitation.consumedAt !== null) {
      status = "used";
    } else if (invitation.expiresAt <= now) {
      status = "expired";
    }
    return {
      canDeleteFiles: invitation.canDeleteFiles,
      createdAt: invitation.createdAt,
      expiresAt: invitation.expiresAt,
      id: invitation.id,
      label: invitation.label,
      role: invitation.role,
      status,
    };
  }
  function serviceRevoke(issuer: Caller, id: string) {
    const invitation = db
      .select()
      .from(pairingInvitations)
      .where(eq(pairingInvitations.id, id))
      .get();
    const grants = grantsOf(issuer);
    if (!(invitation && grants)) {
      return problem(404, { detail: "Invitation not found" });
    }
    if (!holds(grants, deviceGrants(invitation))) {
      return problem(403, { detail: "You can revoke only invitations within your permissions" });
    }
    db.update(pairingInvitations)
      .set({ revokedAt: invitation.revokedAt ?? Date.now() })
      .where(eq(pairingInvitations.id, id))
      .run();
    return serviceSummary({
      ...invitation,
      revokedAt: invitation.revokedAt ?? Date.now(),
    });
  }
  function serviceFind(input: PairingInput, counted: boolean) {
    if (input.secret) {
      return db
        .select()
        .from(pairingInvitations)
        .where(eq(pairingInvitations.secretHash, hash(input.secret)))
        .get();
    }
    const code = normalizeCode(input.code ?? "");
    if (code.length !== 10) {
      return;
    }
    // ";" follows ":", so this range is the selector's prefix and uses the unique index.
    const candidates = db
      .select()
      .from(pairingInvitations)
      .where(
        and(
          gte(pairingInvitations.codeHash, `${code.slice(0, 3)}:`),
          lt(pairingInvitations.codeHash, `${code.slice(0, 3)};`),
        ),
      )
      .all();
    const match = candidates.find((invitation) =>
      timingSafeEqual(
        Buffer.from(invitation.codeHash),
        Buffer.from(codeDigest(code, invitation.issuer)),
      ),
    );
    if (match || !counted) {
      return match;
    }
    // A wrong secret for a live selector counts against that invitation and burns it.
    const now = Date.now();
    for (const invitation of candidates) {
      if (invitation.consumedAt === null && invitation.revokedAt === null) {
        const failedAttempts = invitation.failedAttempts + 1;
        db.update(pairingInvitations)
          .set({
            failedAttempts,
            revokedAt: failedAttempts >= MAX_CODE_ATTEMPTS ? now : null,
          })
          .where(eq(pairingInvitations.id, invitation.id))
          .run();
      }
    }
  }
  /** An invitation is only as valid as its issuer's current, unrevoked grants. */
  function serviceIssuerHolds(invitation: Invitation) {
    if (invitation.issuer === "owner") {
      return true;
    }
    if (invitation.issuer === CONTAINER_ISSUER) {
      return instance.container;
    }
    const issuer = db
      .select()
      .from(authorizedDevices)
      .where(eq(authorizedDevices.id, invitation.issuer))
      .get();
    return Boolean(issuer && issuer.revokedAt === null && holds(deviceGrants(issuer), invitation));
  }
  /** The client behind the companion or a trusted proxy, which overwrite X-Forwarded-For. */
  function serviceClient(request: Request, peerAddress: string | undefined) {
    return clientAddress(request, peerAddress, access.policy());
  }
  function servicePreview(input: PairingInput, request: Request, peerAddress: string | undefined) {
    const now = Date.now();
    const client = serviceClient(request, peerAddress);
    const invitation = input.secret ? serviceFind(input, false) : undefined;
    if (!invitation) {
      if (serviceFailures.limited(client, now)) {
        return problem(429, { detail: "Too many attempts. Wait a minute and try again" });
      }
      serviceFailures.record(client, now);
      return problem(401, { detail: "This invitation is not valid. Check the link or code" });
    }
    const summary = serviceSummary({
      ...invitation,
      revokedAt: invitation.revokedAt ?? (serviceIssuerHolds(invitation) ? null : now),
    });
    if (summary.status !== "active") {
      return problem(410, {
        detail: `This invitation was ${summary.status === "used" ? "already used" : summary.status}. Ask for a new one`,
      });
    }
    const identity = access.identity();
    return {
      canDeleteFiles: invitation.canDeleteFiles,
      expiresAt: invitation.expiresAt,
      role: deviceGrants(invitation).role,
      server: { id: identity.serverId, name: identity.name },
    };
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep one-time invitation validation and redemption atomic.
  function serviceRedeem(input: PairingInput, request: Request, peerAddress: string | undefined) {
    const now = Date.now();
    const client = serviceClient(request, peerAddress);
    if (!(input.secret || input.code) || input.nonce.length < 22) {
      return problem(400, { detail: "Enter an invitation link or code" });
    }
    const label = input.label.trim();
    if (!label || label.length > 64) {
      return problem(400, { detail: "Enter a device name of 64 characters or fewer" });
    }
    const limited = serviceFailures.limited(client, now);
    const invitation = serviceFind(input, !limited);
    if (limited && !(invitation && (input.secret || invitation.issuer === CONTAINER_ISSUER))) {
      return problem(429, { detail: "Too many attempts. Wait a minute and try again" });
    }
    if (!invitation) {
      serviceFailures.record(client, now);
      return problem(401, { detail: "This invitation is not valid. Check the link or code" });
    }
    if (invitation.issuer === CONTAINER_ISSUER && input.kind === "server") {
      return problem(403, { detail: "Use this code in a browser or in the Tofu app" });
    }
    if (invitation.consumedAt !== null) {
      const device = invitation.consumedBy
        ? db
            .select()
            .from(authorizedDevices)
            .where(eq(authorizedDevices.id, invitation.consumedBy))
            .get()
        : undefined;
      // A lost response may be retried once with the same nonce for the same device.
      if (
        device &&
        device.revokedAt === null &&
        device.redemptionNonceHash === hash(input.nonce) &&
        now - invitation.consumedAt <= PAIRING_RETRY_WINDOW
      ) {
        const session = db.transaction((tx) => {
          tx.delete(deviceSessions).where(eq(deviceSessions.deviceId, device.id)).run();
          return access.issueSession(device.id, sessionKinds[device.kind]);
        });
        return { device, session };
      }
      return problem(410, { detail: "This invitation was already used. Ask for a new one" });
    }
    if (invitation.revokedAt !== null || !serviceIssuerHolds(invitation)) {
      return problem(410, { detail: "This invitation was revoked. Ask for a new one" });
    }
    if (invitation.expiresAt <= now) {
      return problem(410, { detail: "This invitation expired. Ask for a new one" });
    }
    const id = crypto.randomUUID();
    const device: Device = {
      canDeleteFiles: invitation.canDeleteFiles,
      createdAt: now,
      grantVersion: 1,
      id,
      invitationId: invitation.id,
      issuer: invitation.issuer,
      kind: input.kind,
      label,
      lastSeenAt: now,
      pairedAt: now,
      profileId: invitation.profileId ?? id,
      redemptionNonceHash: hash(input.nonce),
      revokedAt: null,
      role: invitation.role,
    };
    const session = db.transaction((tx) => {
      const claimed = tx
        .update(pairingInvitations)
        .set({ consumedAt: now, consumedBy: id })
        .where(and(eq(pairingInvitations.id, invitation.id), isNull(pairingInvitations.consumedAt)))
        .returning({ id: pairingInvitations.id })
        .all();
      if (claimed.length !== 1) {
        return null;
      }
      tx.insert(authorizedDevices).values(device).run();
      return access.issueSession(id, sessionKinds[input.kind]);
    });
    if (!session) {
      return problem(410, { detail: "This invitation was already used. Ask for a new one" });
    }
    return { device, session };
  }

  return {
    create: serviceCreate,
    inviteOwner: serviceInviteOwner,
    preview: servicePreview,
    redeem: serviceRedeem,
    revoke: serviceRevoke,
    summary: serviceSummary,
  };
});

export const pairingInvitationsLayer = Layer.effect(PairingInvitations, make);
