import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/(login)")
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <main className="mx-auto min-h-dvh w-[min(100%,465px)] px-6 pt-10 pb-12">
      <div className="mb-7 flex items-center gap-[9px] text-[18px] font-[650]">
        <img alt="" height={32} src="/favicon.ico" width={32} />
        <span>Tofu</span>
      </div>
      {children}
    </main>
  ));
