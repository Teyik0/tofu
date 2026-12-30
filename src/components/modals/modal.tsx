import type { OpenedTorrent } from "../../api/modules/desktop/service";
import type { Destination } from "../../api/modules/destinations/model";
import type {
  LibraryTorrent,
  LibraryTorrentDetail,
} from "../../api/modules/torrents/helpers/projection";
import { AddTorrentModal } from "./add-torrent-modal";
import { CategoryModal } from "./category-modal";
import { DestinationModal } from "./destination-modal";
import { DropTorrentModal } from "./drop-torrent-modal";
import { LocateTorrentModal } from "./locate-torrent-modal";
import type { ModalProps } from "./modal-form";
import { OpenTorrentModal } from "./open-torrent-modal";
import { PeerModal } from "./peer-modal";
import { RemoveTorrentModal } from "./remove-torrent-modal";
import { RenameTorrentModal } from "./rename-torrent-modal";
import { TagsModal } from "./tags-modal";
import { TrackersModal } from "./trackers-modal";

export function Modal(props: ModalProps) {
  switch (props.modal.type) {
    case "add":
      return <AddTorrentModal {...props} modal={props.modal} />;
    case "drop":
      return <DropTorrentModal {...props} modal={props.modal} />;
    case "open":
      return <OpenTorrentModal {...props} modal={props.modal} />;
    case "destination":
      return <DestinationModal {...props} modal={props.modal} />;
    case "trackers":
      return <TrackersModal {...props} modal={props.modal} />;
    case "peer":
      return <PeerModal {...props} modal={props.modal} />;
    case "locate":
      return <LocateTorrentModal {...props} modal={props.modal} />;
    case "rename":
      return <RenameTorrentModal {...props} modal={props.modal} />;
    case "remove":
      return <RemoveTorrentModal {...props} modal={props.modal} />;
    case "category":
      return <CategoryModal {...props} modal={props.modal} />;
    case "tags":
      return <TagsModal {...props} modal={props.modal} />;
    default:
      return null;
  }
}

export type FormModalKind =
  | { type: "add"; destinationId: string }
  | { type: "drop"; files: File[] }
  | { type: "open"; torrent: OpenedTorrent }
  | { type: "destination"; destination: Destination | null }
  | { type: "remove"; torrents: LibraryTorrent[] }
  | { type: "category"; categoryId?: string | null; torrents: LibraryTorrent[] }
  | { type: "tags"; torrents: LibraryTorrent[] }
  | { type: "rename"; torrent: LibraryTorrent; path: string }
  | { type: "trackers"; torrent: LibraryTorrentDetail }
  | { type: "locate"; torrent: LibraryTorrentDetail }
  | { type: "peer"; torrent: LibraryTorrentDetail };
