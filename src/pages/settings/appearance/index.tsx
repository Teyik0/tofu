import { defineRoute } from "@teyik0/furin";
import { getRouteApi } from "@teyik0/furin/client";
import { useAtom } from "jotai";

import { SettingsGroup, SettingsRow } from "../-settings-row";
import type { ThemePreference } from "../../../api/modules/torrents/helpers/settings-model";
import { OptionSelect } from "../../../components/option-select";
import type { DetailPosition } from "../../../state/workspace";
import {
  detailPositionAtom,
  detailPositionCookie,
  themeAtom,
  themeStorageKey,
} from "../../../state/workspace";

export const route = defineRoute("/settings/appearance/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "Appearance settings — Tofu" }] }))
  .page(() => {
    const { dashboard } = getRouteApi("/settings/appearance").useLoaderData();
    const [theme, setTheme] = useAtom(themeAtom);
    const [detailPosition, setDetailPosition] = useAtom(detailPositionAtom);
    if (!dashboard) {
      return null;
    }
    return (
      <div>
        <SettingsGroup legend="Interface">
          <SettingsRow
            description={
              <>
                Applies to this device for {dashboard.server.name}. System follows your device’s
                appearance automatically.
              </>
            }
            descriptionId="appearance-description"
            htmlFor="appearance-theme"
            label="Appearance"
          >
            <OptionSelect
              ariaDescribedBy="appearance-description"
              className="w-[190px] shrink-0"
              disabled={false}
              id="appearance-theme"
              onValueChange={(next) => {
                window.localStorage.setItem(themeStorageKey(dashboard.server.id), next);
                setTheme(next);
              }}
              options={themeOptions}
              value={theme}
            />
          </SettingsRow>
          <SettingsRow
            description={
              <>
                Shows the selected torrent beside the list or docked below it. Narrow windows stack
                the details under the list.
              </>
            }
            descriptionId="detail-position-description"
            htmlFor="appearance-detail-position"
            label="Torrent details"
          >
            <OptionSelect
              ariaDescribedBy="detail-position-description"
              className="w-[190px] shrink-0"
              disabled={false}
              id="appearance-detail-position"
              onValueChange={(next) => {
                // biome-ignore lint/suspicious/noDocumentCookie: SSR reads this device preference from the request.
                document.cookie = `${detailPositionCookie}=${next}; path=/; max-age=31536000; samesite=lax`;
                setDetailPosition(next);
              }}
              options={detailPositionOptions}
              value={detailPosition}
            />
          </SettingsRow>
        </SettingsGroup>
      </div>
    );
  });

const themeOptions = [
  { label: "System (default)", value: "system" },
  { label: "Light", value: "light" },
  { label: "Dark", value: "dark" },
] satisfies { label: string; value: ThemePreference }[];
const detailPositionOptions = [
  { label: "Right (default)", value: "right" },
  { label: "Bottom", value: "bottom" },
] satisfies { label: string; value: DetailPosition }[];
