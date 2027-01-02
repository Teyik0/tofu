import { defineRoute } from "@teyik0/furin";

import { Downloads } from "@/components/downloads";
import { Features } from "@/components/features";
import { Hero } from "@/components/hero";
import { latestRelease } from "@/lib/release";
import { assets, repositoryUrl } from "@/lib/site";

export const route = defineRoute("/")
  .config({ mode: "ssg" })
  .loader(async () => ({ release: await latestRelease() }))
  .page(({ release }) => (
    <>
      <div aria-hidden="true" className="pieces" />
      <header className="mx-auto flex max-w-6xl items-center justify-between px-5 py-6">
        <a className="flex items-center gap-3 text-xl font-bold" href="#top">
          <img alt="" height={36} src={`${assets}/tofu.webp`} width={36} />
          Tofu
        </a>
        <nav aria-label="Main" className="text-muted flex gap-6 font-medium">
          <a className="hover:text-paper" href="#download">
            Download
          </a>
          <a className="hover:text-paper" href={repositoryUrl}>
            GitHub
          </a>
        </nav>
      </header>
      <main id="top">
        <Hero release={release} />
        <Features />
        <Downloads release={release} />
      </main>
      <footer className="text-muted mx-auto flex max-w-6xl flex-col gap-3 px-5 py-14 text-sm">
        <p>
          Tofu is free and open source under the{" "}
          <a className="link" href={`${repositoryUrl}/blob/main/LICENSE.md`}>
            MIT license
          </a>
          . Only download and share what you have the right to.
        </p>
        <p>
          Film shown in the demo: Sintel © copyright Blender Foundation |{" "}
          <a className="link" href="https://durian.blender.org">
            durian.blender.org
          </a>
          ,{" "}
          <a className="link" href="https://creativecommons.org/licenses/by/3.0/">
            CC BY 3.0
          </a>
        </p>
      </footer>
    </>
  ));
