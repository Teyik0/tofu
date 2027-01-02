import { useSyncExternalStore } from "react";

import type { Release } from "@/lib/release";
import { assets, repositoryUrl } from "@/lib/site";

const mobile = /android|iphone|ipad|mobile/iu;
const unchanging = () => () => undefined;

export function Hero({ release }: { release: Release }) {
  const platform = useSyncExternalStore(unchanging, visitorPlatform, () => null);
  const target = {
    linux: { ...release.linuxX64, detail: "x64", label: "Download for Linux" },
    macos: { ...release.macos, detail: "Apple Silicon", label: "Download for macOS" },
    windows: { ...release.windows, detail: "x64", label: "Download for Windows" },
  };
  const download = platform ? target[platform] : null;
  return (
    <section className="mx-auto max-w-6xl px-5 pt-12 sm:pt-20">
      <h1 className="text-5xl leading-none font-extrabold tracking-tight text-balance sm:text-7xl lg:text-8xl">
        Torrent clients still look like 2008. <span className="text-leaf">Tofu doesn't.</span>
      </h1>
      <p className="text-muted mt-8 max-w-xl text-xl text-pretty">
        A clean, modern home for your torrents. Free and open source, on macOS, Windows and Linux.
      </p>
      <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-4">
        <a className="button" href={download?.url ?? "#download"}>
          {download?.label ?? "Get Tofu for your computer"}
        </a>
        <p className="text-muted text-sm">
          {download ? (
            <>
              Version {release.version}, {download.detail}, {download.size}.{" "}
              <a className="link" href="#download">
                Other systems and install steps
              </a>
            </>
          ) : (
            <>
              Version {release.version}.{" "}
              <a className="link" href={repositoryUrl}>
                Read the source code
              </a>
            </>
          )}
        </p>
      </div>
      {/* biome-ignore lint/a11y/useMediaCaption: The film has music and no speech. */}
      <video
        aria-label="Introducing Tofu, a 48 second film"
        className="frame mt-16 aspect-4/5 w-full bg-black sm:aspect-video"
        controls
        playsInline
        poster={`${assets}/poster.webp`}
        preload="none"
      >
        <source
          media="(max-width: 639px)"
          src={`${assets}/introducing-tofu-tall.mp4`}
          type="video/mp4"
        />
        <source src={`${assets}/introducing-tofu.mp4`} type="video/mp4" />
      </video>
    </section>
  );
}

function visitorPlatform() {
  const { maxTouchPoints, userAgent } = navigator;
  if (mobile.test(userAgent)) {
    return null;
  }
  if (userAgent.includes("Mac")) {
    return maxTouchPoints > 1 ? null : "macos";
  }
  if (userAgent.includes("Windows")) {
    return "windows";
  }
  return userAgent.includes("Linux") ? "linux" : null;
}
