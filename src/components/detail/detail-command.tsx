import { focus, Form, reset, setErrors, setInput, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import * as v from "valibot";

import type { DetailActionsProps, useDetailActions } from "../../hooks/use-detail-actions";
import { api } from "../../lib/client";
import { speed } from "../format";

type Command =
  | { kind: "pause" | "resume" | "verify" | "copy" | "open" | "remove" }
  | { kind: "limit"; key: "downloadLimit" | "uploadLimit"; value: number }
  | { kind: "seed"; key: "ratio" | "minutes" | "inactiveMinutes"; value: number | null }
  | { kind: "tag" | "untag" | "category"; value: string }
  | { kind: "force" | "sequential"; on: boolean }
  | { kind: "queue"; position: "top" | "up" | "down" | "bottom" };

const WHITESPACE = /\s+/u;
const SIMPLE = new Set(["pause", "resume", "verify", "open", "remove"]);
const RATE = /^(?<amount>\d+(?:\.\d+)?)\s*(?<unit>k|kib|m|mib)?(?:\/s)?$/u;
const SWITCH = { off: false, on: true } as const;
const QUEUE = new Set(["top", "up", "down", "bottom"]);
const SEED_KEYS = { idle: "inactiveMinutes", ratio: "ratio", time: "minutes" } as const;

/** Reads one typed command; null when the text is not a command. */
function parseCommand(text: string): Command | null {
  const [verb = "", ...rest] = text.toLowerCase().split(WHITESPACE);
  const argument = rest.join(" ");
  if (SIMPLE.has(verb) && !argument) {
    return { kind: verb as "pause" | "resume" | "verify" | "open" | "remove" };
  }
  if (verb === "copy" && (argument === "" || argument === "magnet")) {
    return { kind: "copy" };
  }
  if (verb === "limit" && (rest[0] === "down" || rest[0] === "up")) {
    const value = rest.slice(1).join("");
    const rate = RATE.exec(value);
    if (value !== "off" && !rate) {
      return null;
    }
    return {
      key: rest[0] === "down" ? "downloadLimit" : "uploadLimit",
      kind: "limit",
      // Plain numbers are MiB/s; `k` selects KiB/s.
      value: rate
        ? Math.round(
            Number(rate.groups?.amount) * (rate.groups?.unit?.startsWith("k") ? 1024 : 1024 ** 2),
          )
        : -1,
    };
  }
  if (verb === "seed" && rest.length === 2 && rest[0] && rest[0] in SEED_KEYS) {
    const value = rest[1] === "inherit" ? null : rest[1] === "off" ? -1 : Number(rest[1]);
    if (value !== null && !(Number.isFinite(value) && value >= -1)) {
      return null;
    }
    return { key: SEED_KEYS[rest[0] as keyof typeof SEED_KEYS], kind: "seed", value };
  }
  if ((verb === "tag" || verb === "untag" || verb === "category") && argument) {
    // Tags and category names keep the case the user typed.
    return { kind: verb, value: text.trim().slice(verb.length).trim() };
  }
  if ((verb === "force" || verb === "sequential") && (argument === "on" || argument === "off")) {
    return { kind: verb, on: SWITCH[argument] };
  }
  if (verb === "queue" && QUEUE.has(argument)) {
    return { kind: "queue", position: argument as "top" | "up" | "down" | "bottom" };
  }
  return null;
}

// Each suggestion fills the input; the label explains what it does once applied.
const SUGGESTIONS = [
  { label: "limit down 5", text: "limit down 5", title: "Limit download to 5 MiB/s" },
  { label: "limit up off", text: "limit up off", title: "Remove the upload limit" },
  { label: "seed ratio 2", text: "seed ratio 2", title: "Stop seeding at ratio 2" },
  { argument: "tag name", label: "tag <name>", text: "tag ", title: "Add a tag" },
  {
    argument: "thread name",
    label: "category <thread>",
    text: "category ",
    title: "Move to another thread",
  },
  { label: "sequential on", text: "sequential on", title: "Download pieces in order" },
  { label: "queue top", text: "queue top", title: "Move to the top of the queue" },
  { label: "verify", text: "verify", title: "Verify downloaded files" },
  { label: "copy magnet", text: "copy magnet", title: "Copy the magnet link" },
  { label: "remove", text: "remove", title: "Remove this torrent" },
];

const SEED_LABELS = {
  inactiveMinutes: (value: number) => `Stop seeding after ${value} idle minutes`,
  minutes: (value: number) => `Stop seeding after ${value} minutes`,
  ratio: (value: number) => `Stop seeding at ratio ${value}`,
};
const QUEUE_LABELS = {
  bottom: "Move to the bottom of the queue",
  down: "Move down in the queue",
  top: "Move to the top of the queue",
  up: "Move up in the queue",
};

/** What pressing Enter will do, in plain words. */
function describeCommand(command: Command) {
  switch (command.kind) {
    case "pause":
      return "Pause this torrent";
    case "resume":
      return "Resume this torrent";
    case "verify":
      return "Verify downloaded files";
    case "open":
      return "Open the download folder";
    case "copy":
      return "Copy the magnet link";
    case "remove":
      return "Remove this torrent (asks for confirmation)";
    case "limit": {
      const direction = command.key === "downloadLimit" ? "download" : "upload";
      return command.value < 0
        ? `Remove the ${direction} limit`
        : `Limit ${direction} to ${speed(command.value)}`;
    }
    case "seed":
      if (command.value === null) {
        return "Use the default seeding limit";
      }
      return command.value < 0
        ? "Seed without this limit"
        : SEED_LABELS[command.key](command.value);
    case "tag":
      return `Add the tag "${command.value}"`;
    case "untag":
      return `Remove the tag "${command.value}"`;
    case "category":
      return command.value.toLowerCase() === "none"
        ? "Remove the thread"
        : `Move to the thread "${command.value}"`;
    case "force":
      return command.on ? "Force start, ignoring the queue" : "Stop forcing the start";
    case "sequential":
      return command.on ? "Download pieces in order" : "Download the rarest pieces first";
    case "queue":
      return QUEUE_LABELS[command.position];
    default:
      return null;
  }
}

/** A command line for the torrent's settings and actions, replacing scattered forms. */
export function DetailCommand({
  torrent,
  data,
  model,
  busy,
  act,
  open,
}: DetailActionsProps & { model: ReturnType<typeof useDetailActions> }) {
  const form = useForm({
    schema: v.object({
      command: v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1, "Type a command"),
        v.transform(parseCommand),
        v.check(
          (command) => command !== null,
          "Unknown command. Pick one of the suggestions below.",
        ),
      ),
    }),
  });
  const field = useField(form, { path: ["command"] });
  const endpoint = api.torrents({ id: torrent.id });
  const options = useMutation(endpoint.options.patch);
  const queue = useMutation(endpoint.queue.post);
  const organize = useMutation(endpoint.organization.put);
  const magnet = data.detailHost?.id === torrent.id ? data.detailHost.magnet : null;
  const typed = (field.input ?? "").trim();
  const parsed = typed ? parseCommand(typed) : null;
  const preview = parsed ? describeCommand(parsed) : null;
  const awaiting = SUGGESTIONS.find(
    (suggestion) => "argument" in suggestion && suggestion.text.trim() === typed.toLowerCase(),
  );
  return (
    <Form
      of={form}
      onSubmit={async ({ command }) => {
        if (!command) {
          return;
        }
        const organization = {
          autoManaged: torrent.autoManaged,
          categoryId: torrent.categoryId,
          tags: torrent.tags,
        };
        let task: (() => Promise<unknown>) | null = null;
        switch (command.kind) {
          case "pause":
          case "resume":
          case "verify":
            task = () => model[command.kind as "pause" | "resume" | "verify"].mutateAsync();
            break;
          case "open":
            task = () => model.reveal.mutateAsync();
            break;
          case "copy":
            if (!magnet) {
              setErrors(form, { errors: ["The magnet link is not available"], path: ["command"] });
              return;
            }
            task = () => navigator.clipboard.writeText(magnet);
            break;
          case "remove":
            open({ torrent, type: "remove" });
            break;
          case "limit":
            task = () => options.mutateAsync({ [command.key]: command.value });
            break;
          case "seed":
            task = () =>
              options.mutateAsync({
                seeding: { ...torrent.seeding, [command.key]: command.value },
              });
            break;
          case "force":
            task = () => options.mutateAsync({ forceStart: command.on });
            break;
          case "sequential":
            task = () => options.mutateAsync({ strategy: command.on ? "sequential" : "rarest" });
            break;
          case "queue":
            task = () => queue.mutateAsync({ position: command.position });
            break;
          case "tag":
          case "untag":
            task = () =>
              organize.mutateAsync({
                ...organization,
                tags:
                  command.kind === "tag"
                    ? [...new Set([...torrent.tags, command.value])]
                    : torrent.tags.filter((tag) => tag !== command.value),
              });
            break;
          case "category": {
            const name = command.value.toLowerCase();
            const destination = data.destinations.find((item) => item.name.toLowerCase() === name);
            if (!(destination || name === "none")) {
              setErrors(form, {
                errors: [`No thread is named ${command.value}`],
                path: ["command"],
              });
              return;
            }
            task = () =>
              organize.mutateAsync({ ...organization, categoryId: destination?.id ?? null });
            break;
          }
          default:
            break;
        }
        if (task) {
          await act(torrent.id, task);
        }
        reset(form);
      }}
    >
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <label
          className="text-muted-foreground text-[10.5px] font-semibold tracking-[0.07em] uppercase"
          htmlFor={`command-${torrent.id}`}
        >
          Quick command
        </label>
        <span className="text-muted-foreground text-[10.5px]">Type, then press Enter</span>
      </div>
      <div className="focus-within:ring-ring/40 flex h-[34px] items-center gap-2 rounded-[10px] border border-(--line) bg-(--soft) px-2.5 text-[12.5px] focus-within:ring-2">
        <span aria-hidden="true" className="text-muted-foreground font-(family-name:--mono)">
          ›
        </span>
        <input
          {...field.props}
          aria-describedby={`command-help-${torrent.id}`}
          aria-invalid={Boolean(field.errors)}
          autoComplete="off"
          className="placeholder:text-muted-foreground min-w-0 flex-1 border-0 bg-transparent font-(family-name:--mono) text-[12px] outline-none"
          disabled={busy}
          id={`command-${torrent.id}`}
          placeholder="e.g. limit down 5"
          spellCheck={false}
          value={field.input ?? ""}
        />
        {preview ? (
          <kbd className="text-muted-foreground shrink-0 text-[10.5px]">⏎ apply</kbd>
        ) : null}
      </div>
      <p
        aria-live="polite"
        className="text-muted-foreground data-[error=true]:text-destructive data-[ready=true]:text-foreground mt-1.5 min-h-[17px] text-[11.5px]"
        data-error={Boolean(field.errors)}
        data-ready={preview !== null && !field.errors}
        id={`command-help-${torrent.id}`}
        role={field.errors ? "alert" : undefined}
      >
        {field.errors
          ? field.errors[0]
          : preview
            ? `Enter will: ${preview}`
            : awaiting && "argument" in awaiting
              ? `Now type the ${awaiting.argument}, then press Enter.`
              : typed
                ? "Not a complete command yet. Pick a suggestion below."
                : "Pick a suggestion below, or type a command."}
      </p>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {SUGGESTIONS.map((suggestion) => (
          <button
            className="text-muted-foreground hover:text-foreground rounded-[5px] border border-(--line) px-1.5 py-0.5 font-(family-name:--mono) text-[10.5px] hover:bg-(--surface-hover)"
            key={suggestion.label}
            onClick={() => {
              setInput(form, { input: suggestion.text, path: ["command"] });
              focus(form, { path: ["command"] });
            }}
            title={suggestion.title}
            type="button"
          >
            {suggestion.label}
          </button>
        ))}
      </div>
    </Form>
  );
}
