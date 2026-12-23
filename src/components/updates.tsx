import { useMutation, useQuery } from "@teyik0/furin/client";
import { DownloadIcon, LoaderCircleIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useState } from "react";

import type { UpdateState } from "../api/modules/updates/service";
import { useAsyncAction } from "../hooks/use-async-action";
import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "./ui/field";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

function statusText(state: UpdateState) {
  const { status } = state;
  if (status === "downloading") {
    return state.progress === null
      ? "Preparing update…"
      : `Downloading update… ${Math.round(state.progress)}%`;
  }
  return status === "ready"
    ? `Version ${state.latestVersion} is ready. Restart to install; your downloads and settings are preserved.`
    : status === "restarting"
      ? "Saving downloads and restarting to install the update…"
      : status === "available"
        ? `Version ${state.latestVersion} is available.`
        : status === "current"
          ? "Current version of the application."
          : status === "no-release"
            ? "No release has been published yet."
            : status === "checking"
              ? "Checking releases…"
              : status === "error"
                ? (state.error ?? "Unable to check for updates.")
                : "Updates are checked at startup and every six hours.";
}

export function SidebarUpdateAction() {
  const controls = useUpdateControls();
  const [progressError, setProgressError] = useState<string | null>(null);
  const { data, loadingError, check, download, checking, available, ready, updating } = controls;
  // Hidden ref host: polls progress while updating and stops in its cleanup.
  const pollProgress = useCallback(() => {
    if (!updating) {
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { error: refreshError } = await api.updates.get.live();
        if (refreshError) {
          throw refreshError;
        }
        if (active) {
          setProgressError(null);
        }
      } catch (cause) {
        if (active) {
          setProgressError(errorMessage(cause, "Unable to load update progress"));
        }
      } finally {
        if (active) {
          timer = setTimeout(poll, 500);
        }
      }
    };
    timer = setTimeout(poll, 500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [updating]);
  const label = sidebarLabel(controls);
  const error = download.error ?? check.error ?? data?.error ?? (updating ? progressError : null);
  return (
    <div className="flex">
      <span aria-hidden="true" className="hidden" ref={pollProgress} />
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              aria-busy={checking || download.busy || updating}
              aria-label={label}
              className="rounded-full"
              disabled={!data || checking || download.busy || updating}
              onClick={controls.activate}
              size="icon"
              type="button"
              variant={available || ready ? "secondary" : "ghost"}
            >
              <UpdateIcon controls={controls} sidebar />
            </Button>
          }
        />
        <TooltipContent side="top">{error ?? label}</TooltipContent>
      </Tooltip>
      <span className="sr-only" role="status">
        {label}
      </span>
      {Boolean(error || loadingError) && (
        <p className="sr-only" role="alert">
          {error ?? "Unable to load updates"}
        </p>
      )}
    </div>
  );
}

export function UpdatesPanel({ disabled }: { disabled: boolean }) {
  const controls = useUpdateControls();
  const { data, loadingError, check, download, checking, available, ready, updating } = controls;
  const checkLabel = panelLabel(controls);
  const failure =
    check.error ??
    download.error ??
    data?.error ??
    (loadingError ? "Unable to load updates" : null);
  return (
    <FieldSet>
      <FieldLegend>About</FieldLegend>
      <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border">
        <Field
          className="border-border items-center gap-6 px-5 py-[22px] not-first:border-t has-[>[data-slot=field-content]]:items-center max-[760px]:flex-wrap max-[760px]:gap-4 max-[760px]:px-4 max-[760px]:py-[18px] [&_[data-slot=field-content]]:min-w-0 [&_[data-slot=field-content]]:gap-2 max-[760px]:[&_[data-slot=field-content]]:basis-full [&>input]:w-[150px] [&>input]:shrink-0"
          orientation="horizontal"
        >
          <FieldContent>
            <FieldLabel>
              Version
              <span className="text-muted-foreground font-normal">
                {data ? `v${data.currentVersion}` : "—"}
              </span>
            </FieldLabel>
            <FieldDescription role="status">
              {data ? statusText(data) : "Loading update status…"}
            </FieldDescription>
          </FieldContent>
          <Button
            aria-busy={download.busy || checking || updating}
            disabled={disabled || download.busy || checking || updating}
            onClick={() => (available || ready ? void download.download() : check.check())}
            size="sm"
            type="button"
            variant={available || ready ? "default" : "outline"}
          >
            <UpdateIcon controls={controls} />
            {checkLabel}
          </Button>
        </Field>
      </FieldGroup>
      {failure !== null && (
        <Alert variant="destructive">
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}
    </FieldSet>
  );
}

function useUpdateControls() {
  const { data: live, error: loadingError } = useQuery(api.updates.get.live());
  const data = live && "status" in live ? live : undefined;
  const checkMutation = useMutation(api.updates.check.post);
  const prepare = useMutation(api.updates.prepare.post);
  const install = useMutation(api.updates.install.post);
  const openDownload = useMutation(api.updates["open-download"].post);
  const checkAction = useAsyncAction("Unable to verify");
  const downloadAction = useAsyncAction("Unable to download");
  const check = {
    busy: checkAction.busy,
    check: () =>
      checkAction.action(async () => {
        // Visible feedback must finish even when reduced motion disables animation events.
        const feedback = new Promise<void>((resolve) => setTimeout(resolve, 500));
        try {
          await checkMutation.mutateAsync();
          const { error: refreshError } = await api.updates.get.live();
          if (refreshError) {
            throw refreshError;
          }
        } finally {
          await feedback;
        }
      }),
    error: checkAction.error,
  };
  const download = {
    busy: downloadAction.busy,
    download: () =>
      downloadAction.run(async () => {
        if (data?.automatic) {
          await (data.status === "ready" ? install.mutateAsync() : prepare.mutateAsync());
          const { error: refreshError } = await api.updates.get.live();
          if (refreshError) {
            throw refreshError;
          }
          return;
        }
        const result = await openDownload.mutateAsync();
        if (result && "opened" in result && !result.opened) {
          window.location.assign("/api/updates/download");
        }
      }),
    error: downloadAction.error,
  };
  const checking = check.busy || data?.status === "checking";
  const available = data?.status === "available";
  const ready = data?.status === "ready";
  const updating = data?.status === "downloading" || data?.status === "restarting";
  const downloading = data?.status === "downloading" || (download.busy && !ready && !updating);
  const activate = () => {
    if (!data || checking || download.busy || updating) {
      return;
    }
    if (available || ready) {
      void download.download();
    } else {
      check.check();
    }
  };
  return {
    activate,
    available,
    check,
    checking,
    data,
    download,
    downloading,
    loadingError,
    ready,
    updating,
  };
}

type UpdateControls = ReturnType<typeof useUpdateControls>;
function sidebarLabel({ data, checking, available, ready, updating, download }: UpdateControls) {
  return updating && data
    ? statusText(data)
    : download.busy
      ? "Starting download…"
      : ready
        ? "Restart to Update"
        : checking
          ? "Checking for updates…"
          : available && data
            ? `Update ${data.latestVersion} ready to download`
            : "Check for updates";
}
function panelLabel({ data, checking, available, ready, download }: UpdateControls) {
  return data?.status === "restarting"
    ? "Restarting…"
    : download.busy || data?.status === "downloading"
      ? "Downloading…"
      : ready
        ? "Restart to Update"
        : available && data
          ? data.automatic
            ? "Download Update"
            : "Download"
          : checking
            ? "Checking…"
            : data?.status === "current"
              ? "Up to Date"
              : "Check for Updates";
}

function UpdateIcon({
  controls,
  sidebar = false,
}: {
  controls: UpdateControls;
  sidebar?: boolean;
}) {
  const { data, download, downloading, updating, available, checking } = controls;
  const icon = sidebar ? undefined : "inline-start";
  return downloading ? (
    <UpdateDownloadIcon
      progress={data?.status === "downloading" ? data.progress : null}
      sidebar={sidebar}
    />
  ) : updating || download.busy ? (
    <LoaderCircleIcon className="motion-safe:animate-spin" data-icon={icon} />
  ) : available && !(sidebar && checking) ? (
    sidebar ? (
      <span className="relative flex">
        <DownloadIcon aria-hidden="true" />
        <span
          aria-hidden="true"
          className="ring-secondary absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-current ring-2"
        />
      </span>
    ) : (
      <DownloadIcon data-icon="inline-start" />
    )
  ) : (
    <RefreshCwIcon className={checking ? "motion-safe:animate-spin" : undefined} data-icon={icon} />
  );
}

function UpdateDownloadIcon({
  progress,
  sidebar = false,
}: {
  progress: number | null;
  sidebar?: boolean;
}) {
  const value = progress === null ? null : Math.min(100, Math.max(0, progress));
  return (
    <span
      aria-hidden="true"
      className="group/download relative grid size-6 shrink-0 place-items-center text-(--inbound) data-[sidebar=true]:size-7"
      data-icon="inline-start"
      data-indeterminate={value === null}
      data-sidebar={sidebar}
    >
      <span className="absolute inset-0 motion-safe:group-data-[indeterminate=true]/download:animate-spin [&_circle]:fill-none [&_circle]:stroke-[2.5]">
        <svg aria-hidden="true" className="size-full" viewBox="0 0 32 32">
          <circle className="stroke-(--progress-track)" cx="16" cy="16" r="14" />
          <circle
            className="stroke-current transition-[stroke-dashoffset] duration-600 ease-[ease] [stroke-linecap:round]"
            cx="16"
            cy="16"
            pathLength="100"
            r="14"
            strokeDasharray="100"
            strokeDashoffset={100 - (value ?? 25)}
            transform="rotate(-90 16 16)"
          />
        </svg>
      </span>
      <DownloadIcon />
    </span>
  );
}
