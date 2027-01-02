import { FileCheckIcon, UploadIcon } from "lucide-react";
import { useRef, useState } from "react";

import { bytes } from "./format";
import { Button } from "./ui/button";
import { Field, FieldLabel } from "./ui/field";

export function TorrentFileInput({
  file,
  disabled,
  onChange,
  onError,
}: {
  file: File | null;
  disabled: boolean;
  onChange: (file: File | null) => void;
  onError: (message: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const choose = (files: File[]) => {
    if (disabled) {
      return;
    }
    const [selected] = files;
    if (files.length !== 1 || !selected?.name.toLowerCase().endsWith(".torrent")) {
      onError("Choose a single .torrent file.");
      return;
    }
    onError(null);
    onChange(selected);
  };
  return (
    <Field>
      <FieldLabel className="sr-only" htmlFor="torrent-file">
        .torrent file
      </FieldLabel>
      <input
        accept=".torrent,application/x-bittorrent"
        className="sr-only"
        disabled={disabled}
        id="torrent-file"
        onChange={(event) => choose(Array.from(event.target.files ?? []))}
        ref={input}
        tabIndex={-1}
        type="file"
      />
      <Button
        aria-label="Choose a .torrent file"
        className="border-input! bg-background! data-[dragging=true]:border-primary! data-[selected=true]:border-primary! data-[dragging=true]:bg-accent! data-[selected=true]:bg-accent! h-auto min-h-[120px] w-full justify-center gap-4 border-dashed p-5 whitespace-normal [box-shadow:none]! data-[selected=true]:border-solid"
        data-dragging={dragging}
        data-selected={file !== null}
        disabled={disabled}
        onClick={() => input.current?.click()}
        onDragEnter={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          event.stopPropagation();
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragging(false);
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragging(false);
          choose(Array.from(event.dataTransfer.files));
        }}
        type="button"
        variant="outline"
      >
        <span className="bg-accent text-primary grid size-11 shrink-0 place-items-center rounded-[12px]">
          {file ? (
            <FileCheckIcon className="size-[22px]" />
          ) : (
            <UploadIcon className="size-[22px]" />
          )}
        </span>
        <span className="flex min-w-0 flex-col gap-1.5 text-left">
          <strong
            className="text-[12px] [overflow-wrap:anywhere]"
            data-file-name={file ? true : undefined}
          >
            {file ? file.name : "Drop your .torrent file here"}
          </strong>
          <span className="text-muted-foreground text-[11px]">
            {file ? (
              `${bytes(file.size)} · Click to change file`
            ) : (
              <>
                or <span className="text-primary underline underline-offset-3">browse files</span>
              </>
            )}
          </span>
        </span>
      </Button>
      {file !== null && (
        <Button
          className="self-end"
          disabled={disabled}
          onClick={() => {
            if (input.current) {
              input.current.value = "";
            }
            onChange(null);
            onError(null);
          }}
          size="xs"
          type="button"
          variant="ghost"
        >
          Remove file
        </Button>
      )}
    </Field>
  );
}
