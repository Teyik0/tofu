import { assets } from "@/lib/site";

const features = [
  {
    alt: "Sintel downloading in Tofu, with its speed, time left and downloaded pieces",
    image: "download.webp",
    text: "Paste a link or drop a file. Tofu shows the speed, the time left and every piece as it arrives.",
    title: "Drop a magnet. That's it.",
  },
  {
    alt: "The film Sintel playing",
    image: "play.webp",
    text: "Press play while the rest downloads. Jump ahead and Tofu fetches that part first.",
    title: "Watch it before it's done.",
  },
  {
    alt: "The search palette finding a Linux Mint torrent",
    image: "find.webp",
    text: "⌘K, or Ctrl+K, searches your torrents and the sources you turned on.",
    title: "Find anything.",
  },
  {
    alt: "The qBittorrent import page, with 19 torrents ready to import",
    image: "import.webp",
    text: "Settings → Downloads → Import from qBittorrent. Your categories, tags and limits come along, and your files stay where they are.",
    title: "Bring your library.",
  },
];

export function Features() {
  return (
    <section aria-label="Features" className="mx-auto max-w-6xl px-5 py-28 sm:py-40">
      <div className="flex flex-col gap-24 sm:gap-36">
        {features.map(({ alt, image, text, title }) => (
          <article className="grid items-center gap-8 lg:grid-cols-[1fr_2fr] lg:gap-14" key={image}>
            <FeatureText text={text} title={title} />
            <img
              alt={alt}
              className="frame w-full"
              height={900}
              loading="lazy"
              src={`${assets}/${image}`}
              width={1600}
            />
          </article>
        ))}
        <article className="grid items-center gap-8 lg:grid-cols-[1fr_2fr] lg:gap-14">
          <FeatureText
            text="Pair your phone once, then check, pause or add torrents from its browser."
            title="Your desktop. Your phone."
          />
          <div className="relative pr-[8%] pb-[8%]">
            <img
              alt="The Tofu library on a computer"
              className="frame w-full"
              height={900}
              loading="lazy"
              src={`${assets}/lib.webp`}
              width={1600}
            />
            <img
              alt="The same library on a phone"
              className="frame absolute right-0 bottom-0 w-[24%]"
              height={1515}
              loading="lazy"
              src={`${assets}/phone.webp`}
              width={700}
            />
          </div>
        </article>
      </div>
    </section>
  );
}

function FeatureText({ text, title }: { text: string; title: string }) {
  return (
    <div>
      <h2 className="text-4xl leading-tight font-extrabold tracking-tight text-balance">{title}</h2>
      <p className="text-muted mt-4 text-lg text-pretty">{text}</p>
    </div>
  );
}
