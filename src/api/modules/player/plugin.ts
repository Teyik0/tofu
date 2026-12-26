import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { MediaLinks } from "./services/links";
import { PlaybackPositions } from "./services/positions";

export const playbackPositionsServicePlugin = new Elysia({
  name: "tofu-playback-positions-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("playback", Context.get(services, PlaybackPositions));

export const mediaLinksServicePlugin = new Elysia({
  name: "tofu-media-links-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("mediaLinks", Context.get(services, MediaLinks));
