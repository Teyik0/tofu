/** JSON protocol of the Tofu-owned Node-API binding. No upstream implementation is modified. */
export type Session = object;

export interface OpenOptions {
  announcePort?: number;
  bindAddress?: string;
  /** IP, CIDR or inclusive IP range strings, already validated by Tofu. */
  blocked?: string[];
  dht?: boolean;
  dhtBootstrapNodes?: string;
  dhtPort?: number;
  enableIncomingTcp?: boolean;
  enableOutgoingTcp?: boolean;
  encryption?: "disabled" | "preferred" | "required";
  listenPort?: number;
  lsd?: boolean;
  maxConnections?: number;
  maxConnectionsPerTorrent?: number;
  natPmp?: boolean;
  natUpnp?: boolean;
  pex?: boolean;
  proxy?: {
    type: "none" | "http" | "socks5";
    host: string;
    port: number;
    username: string;
    password: string;
  };
  stunServer?: string;
  userAgent?: string;
  utp?: boolean;
}

export interface AddOptions {
  downloadLimit?: number;
  filePaths?: Record<string, string>;
  id: string;
  op: "add";
  paused?: boolean;
  readOnly?: boolean;
  resumeData?: string;
  savePath: string;
  /** A magnet URI or base64-encoded .torrent bytes. */
  source: string;
  strategy?: "rarest" | "sequential";
  superSeed?: boolean;
  trackers?: string[];
  uploadLimit?: number;
}

export interface FileSnapshot {
  downloaded: number;
  index: number;
  length: number;
  name: string;
  offset: number;
  /** Current local path relative to savePath. */
  path: string;
  priority: number;
  /** Original path in the immutable torrent metadata. */
  torrentPath: string;
}

export interface PeerSnapshot {
  address: string;
  amChoking: boolean;
  amInterested: boolean;
  client: string;
  downloaded: number;
  downloadSpeed: number;
  encrypted: boolean;
  id: string;
  peerChoking: boolean;
  peerInterested: boolean;
  port: number;
  progress: number;
  transport: "tcpIncoming" | "tcpOutgoing" | "utpIncoming" | "utpOutgoing" | "webrtc";
  uploaded: number;
  uploadSpeed: number;
}

export interface TorrentSnapshot {
  admitted: boolean;
  comment: string;
  createdBy: string;
  done: boolean;
  downloaded: number;
  downloadSpeed: number;
  error: string | null;
  /** File layout is emitted once and after an explicit rename/priority change. */
  files: FileSnapshot[] | null;
  hasMetadata: boolean;
  id: string;
  length: number;
  magnet: string;
  /** Full original .torrent metadata, base64 encoded, once available. */
  metadata: string | null;
  name: string;
  numPeers: number;
  numSeeds: number;
  paused: boolean;
  peers: PeerSnapshot[];
  /** Packed MSB-first piece bitfield, base64 encoded; null when unchanged. */
  pieceBits: string | null;
  pieceCount: number;
  pieceLength: number;
  private: boolean;
  progress: number;
  received: number;
  savePath: string;
  state: number;
  trackers: { url: string; tier: number; message: string | null; verified: boolean }[];
  uploaded: number;
  uploadSpeed: number;
  verifiedPieces: number;
}

export interface SessionSnapshot {
  dhtNodes: number;
  downloadSpeed: number;
  listening: boolean;
  /** Actual local UDP listener, distinct from the external SOCKS relay port. */
  localPort: number;
  port: number;
  received: number;
  torrents: TorrentSnapshot[];
  uploaded: number;
  uploadSpeed: number;
  version: string;
}

export interface NativeEvent {
  complete?: number;
  /** Piece bytes or resume bytes, base64 encoded. */
  data?: string;
  id?: string;
  incomplete?: number;
  index?: number;
  interval?: number;
  message?: string;
  piece?: number;
  request?: string;
  type: string;
  url?: string;
}

export function open(optionsJSON: string): Session;
/** Commands return JSON. Errors at the concrete native SDK boundary throw. */
export function command(session: Session, requestJSON: string): string;
export function poll(session: Session): string;
export function close(session: Session): Promise<void>;
export function createTorrent(optionsJSON: string): Promise<Uint8Array<ArrayBuffer>>;
