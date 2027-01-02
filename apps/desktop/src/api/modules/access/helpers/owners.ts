import "@teyik0/furin/server-only";
import { instance } from "../../../lib/instance";
import type { Device } from "../service";
import type { Grants } from "./grants";

export const CONTAINER_ISSUER = "container";

export function isOwnerDevice({ issuer }: Pick<Device, "issuer">) {
  return instance.container && issuer === CONTAINER_ISSUER;
}

export function deviceGrants(device: Pick<Device, "canDeleteFiles" | "issuer" | "role">): Grants {
  return isOwnerDevice(device)
    ? { canDeleteFiles: true, role: "owner" }
    : { canDeleteFiles: device.canDeleteFiles, role: device.role };
}
