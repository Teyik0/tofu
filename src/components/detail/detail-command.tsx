import { focus, Form, reset, setErrors, setInput, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import * as v from "valibot";

import type { DetailActionsProps, useDetailActions } from "../../hooks/use-detail-actions";
import { api } from "../../lib/client";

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

const SUGGESTIONS = [
  "limit down 5",
  "limit up off",
  "seed ratio 2",
  "tag ",
  "category ",
  "sequential on",
  "queue top",
  "verify",
  "copy magnet",
  "remove",
];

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
        v.check((command) => command !== null, "Unknown command. Pick one of the suggestions."),
      ),
    }),
  });
  const field = useField(form, { path: ["command"] });
  const endpoint = api.torrents({ id: torrent.id });
  const options = useMutation(endpoint.options.patch);
  const queue = useMutation(endpoint.queue.post);
  const organize = useMutation(endpoint.organization.put);
  const magnet = data.detailHost?.id === torrent.id ? data.detailHost.magnet : null;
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
      <label
        className="focus-within:ring-ring/40 flex h-[34px] items-center gap-2 rounded-[10px] border border-(--line) bg-(--soft) px-2.5 text-[12.5px] focus-within:ring-2"
        htmlFor={`command-${torrent.id}`}
      >
        <span aria-hidden="true" className="text-muted-foreground font-(family-name:--mono)">
          ›
        </span>
        <input
          {...field.props}
          aria-describedby={`command-help-${torrent.id}`}
          aria-invalid={Boolean(field.errors)}
          aria-label="Torrent command"
          autoComplete="off"
          className="placeholder:text-muted-foreground min-w-0 flex-1 border-0 bg-transparent font-(family-name:--mono) text-[12px] outline-none"
          disabled={busy}
          id={`command-${torrent.id}`}
          placeholder="limit down 5, tag vostfr, seed ratio 2…"
          spellCheck={false}
          value={field.input ?? ""}
        />
        <kbd className="text-muted-foreground text-[10.5px]">⏎ apply</kbd>
      </label>
      {field.errors ? (
        <p className="text-destructive mt-1.5 text-[11.5px]" role="alert">
          {field.errors[0]}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-1.5" id={`command-help-${torrent.id}`}>
        {SUGGESTIONS.map((suggestion) => (
          <button
            className="text-muted-foreground hover:text-foreground rounded-[5px] border border-(--line) px-1.5 py-0.5 font-(family-name:--mono) text-[10.5px] hover:bg-(--surface-hover)"
            key={suggestion}
            onClick={() => {
              setInput(form, { input: suggestion, path: ["command"] });
              focus(form, { path: ["command"] });
            }}
            type="button"
          >
            {suggestion.trim() === suggestion ? suggestion : `${suggestion}…`}
          </button>
        ))}
      </div>
    </Form>
  );
}
