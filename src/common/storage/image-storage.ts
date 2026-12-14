import type { UploadedImage } from './uploaded-image';

export const IMAGE_STORAGE = Symbol('IMAGE_STORAGE');

export interface StoredImage {
  /**
   * What gets persisted in the database. Root-relative for local files, so the value survives a host
   * or port change; clients prefix it with their API origin and treat anything absolute as final.
   */
  url: string;
  key: string;
  contentType: string;
  size: number;
  /**
   * Grid-sized copy of the same picture, or null when a copy would not have paid for itself — an image
   * already at thumbnail size, a lossless format that re-encodes larger, an animation worth keeping.
   */
  thumbnailUrl: string | null;
  /** Bytes in that copy, zero when there is none. */
  thumbnailSize: number;
}

export interface ImageStorage {
  /** Rejects with a typed AppError when the part is missing, oversized, or not really an image. */
  saveImage(file: UploadedImage | undefined): Promise<StoredImage>;

  /**
   * Frees the bytes behind a URL this driver once returned, thumbnail included. A URL it did not issue
   * (an external avatar, a CDN host after a migration) is not an error and frees nothing, so callers can
   * hand it whatever the column held. An already-absent object is success too: the row is gone either way.
   */
  deleteImage(url: string): Promise<void>;

  /** Bytes behind a URL this driver issued, or null when it does not own the URL or the object is gone. */
  byteLength(url: string): Promise<number | null>;

  /**
   * The grid-sized copy this driver made for a URL it issued, or null when there is none. Callers ask
   * with the URL they stored, because a row written before the copy existed simply has nothing to show.
   */
  thumbnailUrlFor(url: string): Promise<string | null>;
}
