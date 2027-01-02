import { useRef, useState } from "react";

import { assets } from "@/lib/site";

export function Film() {
  const video = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  return (
    <div className="relative mt-16">
      {/* biome-ignore lint/a11y/useMediaCaption: The film has music and no speech. */}
      <video
        aria-label="Introducing Tofu, a 48 second film"
        className={`frame w-full bg-black sm:aspect-video ${started ? "aspect-4/5" : "aspect-video"}`}
        controls={started}
        onPlay={() => setStarted(true)}
        playsInline
        poster={`${assets}/poster.webp`}
        preload="none"
        ref={video}
      >
        <source
          media="(max-width: 639px)"
          src={`${assets}/introducing-tofu-tall.mp4`}
          type="video/mp4"
        />
        <source src={`${assets}/introducing-tofu.mp4`} type="video/mp4" />
      </video>
      {started ? null : (
        <button
          className="absolute inset-0 grid cursor-pointer place-items-end justify-center pb-4 sm:pb-10"
          onClick={() => video.current?.play()}
          type="button"
        >
          <span className="button">▶ Watch the film</span>
        </button>
      )}
    </div>
  );
}
