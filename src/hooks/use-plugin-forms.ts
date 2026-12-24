import { getInput, isDirty, reset, useForm } from "@formisch/react";

import type { PluginState } from "../api/modules/plugins/model";
import { pluginFormSchema } from "../api/modules/plugins/model";
import type { PluginForm } from "../lib/plugin-forms";
import { useCleanFormReset } from "./use-clean-form-reset";

function usePluginForm(dailyLimit: number): PluginForm {
  const form = useForm({
    initialInput: { apiKey: "", dailyLimit: String(dailyLimit) },
    schema: pluginFormSchema,
  });
  useCleanFormReset(dailyLimit, isDirty(form, { path: ["dailyLimit"] }), () => {
    if (getInput(form, { path: ["dailyLimit"] }) !== String(dailyLimit)) {
      reset(form, { initialInput: String(dailyLimit), path: ["dailyLimit"] });
    }
  });
  return form;
}

export function usePluginForms(plugins: PluginState[]) {
  const limit = (id: string) => plugins.find((plugin) => plugin.id === id)?.dailyLimit ?? 1000;
  return {
    anilist: usePluginForm(limit("anilist")),
    c411: usePluginForm(limit("c411")),
    nyaa: usePluginForm(limit("nyaa")),
    transmission: usePluginForm(limit("transmission")),
    tsundere: usePluginForm(limit("tsundere")),
    v3x: usePluginForm(limit("v3x")),
  };
}
