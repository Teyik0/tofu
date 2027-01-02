import type { ReactNode } from "react";

import type { Release } from "@/lib/release";
import { assets, repositoryUrl } from "@/lib/site";

export function Downloads({ release }: { release: Release }) {
  return (
    <section className="border-line bg-raised border-t" id="download">
      <div className="mx-auto max-w-6xl px-5 py-24 sm:py-32">
        <img alt="" height={112} loading="lazy" src={`${assets}/tofu.webp`} width={112} />
        <h2 className="mt-6 text-5xl font-extrabold tracking-tight sm:text-6xl">Get Tofu.</h2>
        <p className="text-muted mt-4 text-lg">
          Version {release.version}.{" "}
          <a className="link" href={`${repositoryUrl}/releases/latest`}>
            Release notes and checksums
          </a>
        </p>
        <div className="mt-16 grid gap-16 lg:grid-cols-3 lg:gap-12">
          <Platform
            name="macOS"
            note="For Macs with Apple Silicon (M1 or later). There is no Intel version."
            steps={[
              "Open the file, then drag Tofu to Applications.",
              "Open Tofu. macOS says it could not verify the app: choose Done.",
              <>
                Go to <strong>System Settings → Privacy &amp; Security</strong>, scroll down and
                choose <strong>Open Anyway</strong>.
              </>,
              "Confirm, and Tofu opens.",
            ]}
          >
            <a className="button" href={release.macos.url}>
              Download .dmg
            </a>
            <span className="text-muted text-sm">{release.macos.size}</span>
          </Platform>
          <Platform
            name="Windows"
            note="For 64-bit Windows (x64)."
            steps={[
              "Extract the whole ZIP file.",
              <>
                Run <strong>Tofu-Setup.exe</strong>.
              </>,
              <>
                If Windows protects your PC, choose <strong>More info</strong>, then{" "}
                <strong>Run anyway</strong>.
              </>,
            ]}
          >
            <a className="button" href={release.windows.url}>
              Download .zip
            </a>
            <span className="text-muted text-sm">{release.windows.size}</span>
          </Platform>
          <Platform
            name="Linux"
            note="Needs GTK 3 and WebKitGTK 4.1."
            steps={[
              "Extract the archive.",
              <>
                Run <strong>./installer</strong> in a terminal.
              </>,
            ]}
          >
            <a className="button" href={release.linuxX64.url}>
              Download x64
            </a>
            <a className="link text-sm" href={release.linuxArm64.url}>
              ARM64 version
            </a>
          </Platform>
        </div>
        <div className="border-line mt-20 max-w-2xl border-t pt-10">
          <h3 className="text-xl font-bold">Why does my computer show a warning?</h3>
          <p className="text-muted mt-3 text-pretty">
            Apple charges $99 a year to verify an app, and Windows has a similar paid system. Tofu
            is free, so it skips both. You can{" "}
            <a className="link" href={repositoryUrl}>
              read all of its code
            </a>{" "}
            and compare your download with the checksums of the release.
          </p>
          <p className="text-muted mt-3 text-pretty">
            macOS is the most tested version. Something wrong on Windows or Linux?{" "}
            <a className="link" href={`${repositoryUrl}/issues`}>
              Tell me on GitHub
            </a>
            .
          </p>
        </div>
      </div>
    </section>
  );
}

function Platform({
  children,
  name,
  note,
  steps,
}: {
  children: ReactNode;
  name: string;
  note: string;
  steps: ReactNode[];
}) {
  return (
    <div>
      <h3 className="text-3xl font-extrabold tracking-tight">{name}</h3>
      <p className="text-muted mt-2 lg:min-h-12">{note}</p>
      <div className="mt-6 flex flex-wrap items-center gap-4">{children}</div>
      <ol className="steps mt-8">
        {steps.map((step, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: The steps never change order.
          <li key={index}>{step}</li>
        ))}
      </ol>
    </div>
  );
}
