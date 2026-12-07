import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { MediaLinks } from "./links";
import { PlaybackPositions } from "./positions";

export const playbackPositionsServicePlugin = new Elysia({
  name: "tofu-playback-positions-service",
  normalize: false,
}).decorate("playback", Context.get(services, PlaybackPositions));

export const mediaLinksServicePlugin = new Elysia({
  name: "tofu-media-links-service",
  normalize: false,
}).decorate("mediaLinks", Context.get(services, MediaLinks));
