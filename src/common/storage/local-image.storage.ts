import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { AppError } from '../errors/app-error';
import { ErrorCode } from '../errors/error-codes';
import type { ImageStorage, StorageObject, StoredImage } from './image-storage';
import type { UploadedImage } from './uploaded-image';

/**
 * Signature of each image type we accept, checked against the bytes rather than the declared MIME
 * type: a file is served back to browsers from this origin, so what it is must match what it says.
 */
const SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/gif': (b) => b.length > 6 && ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1')),
  'image/webp': (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export const UPLOAD_PATH_PREFIX = '/uploads/';

/** Exactly what `saveImage` writes: a month folder and one UUID file name, no dot-dot, no sub-paths. */
const KEY_PATTERN =
  /^\d{4}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-thumb)?\.(jpg|png|gif|webp)$/;

/** Longest edge of the copy a grid needs; 320 covers a 3x-density 96px tile with room for a card. */
const THUMB_BOX = 320;
const THUMB_QUALITY = 80;
const THUMB_SUFFIX = '-thumb';

/**
 * Images on the local disk, served by this same process under `/uploads`.
 *
 * This is the only driver today; swapping in a third-party bucket later means providing another
 * `ImageStorage` under the same token, because the stored value in the database is whatever
 * `saveImage` returns — a root-relative path here, an absolute CDN URL there — and both shapes are
 * already accepted by the DTO validators.
 */
@Injectable()
export class LocalImageStorage implements ImageStorage {
  private readonly logger = new Logger(LocalImageStorage.name);
  private readonly rootDir: string;
  private readonly maxBytes: number;

  constructor(config: ConfigService) {
    this.rootDir = resolve(config.get<string>('UPLOAD_DIR') ?? 'uploads');
    this.maxBytes = (config.get<number>('MAX_UPLOAD_MB') ?? 5) * 1024 * 1024;
  }

  /** Absolute directory the HTTP layer must expose at `UPLOAD_PATH_PREFIX`. */
  get absoluteRoot(): string {
    return this.rootDir;
  }

  async saveImage(file: UploadedImage | undefined): Promise<StoredImage> {
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw AppError.badRequest(ErrorCode.noFileUploaded, 'No image file was uploaded');
    }
    if (file.size > this.maxBytes || file.buffer.length > this.maxBytes) {
      throw AppError.unprocessable(
        ErrorCode.imageTooLarge,
        `Image is larger than ${Math.round(this.maxBytes / (1024 * 1024))} MB`,
        { maxBytes: this.maxBytes },
      );
    }

    const contentType = (file.mimetype ?? '').toLowerCase();
    const matches = SIGNATURES[contentType];
    if (!matches || !EXTENSIONS[contentType]) {
      throw AppError.unprocessable(ErrorCode.unsupportedImageType, 'Only JPEG, PNG, GIF and WebP images can be uploaded', {
        received: file.mimetype,
      });
    }
    if (!matches(file.buffer)) {
      throw AppError.unprocessable(
        ErrorCode.unsupportedImageType,
        'The file content does not match the image type it claims to be',
        { received: file.mimetype },
      );
    }

    const month = new Date().toISOString().slice(0, 7);
    const stem = `${month}/${randomUUID()}`;
    const key = `${stem}.${EXTENSIONS[contentType]}`;
    const target = join(this.rootDir, key);

    await mkdir(this.dirnameOf(target), { recursive: true });
    await writeFile(target, file.buffer);

    const thumb = await this.makeThumbnail(file.buffer, stem, contentType);

    return {
      url: `${UPLOAD_PATH_PREFIX}${key}`,
      key,
      contentType,
      size: file.buffer.length,
      thumbnailUrl: thumb?.url ?? null,
      thumbnailSize: thumb?.size ?? 0,
    };
  }

  /**
   * Lists and grids draw the same picture at a fraction of its size, so a 4000px phone shot costs the
   * reader a few megabytes to show a 96px square. The copy is WebP at 320px inside and is only kept when
   * it actually saves bytes; a failure here leaves the upload intact because the original is the asset,
   * the copy is an optimisation.
   */
  private async makeThumbnail(
    buffer: Buffer,
    stem: string,
    contentType: string,
  ): Promise<{ url: string; size: number } | null> {
    if (contentType === 'image/gif') return null;

    try {
      const source = sharp(buffer);
      const meta = await source.metadata();
      if (!meta.width || !meta.height) return null;
      if (meta.width <= THUMB_BOX && meta.height <= THUMB_BOX) return null;

      const bytes = await source
        .resize({ width: THUMB_BOX, height: THUMB_BOX, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: THUMB_QUALITY })
        .toBuffer();
      if (bytes.length === 0 || bytes.length >= buffer.length) return null;

      const key = `${stem}${THUMB_SUFFIX}.webp`;
      await writeFile(join(this.rootDir, key), bytes);
      return { url: `${UPLOAD_PATH_PREFIX}${key}`, size: bytes.length };
    } catch (error) {
      this.logger.warn(`thumbnail skipped for ${stem}: ${(error as Error)?.message ?? 'unknown'}`);
      return null;
    }
  }

  private dirnameOf(path: string): string {
    const index = path.lastIndexOf('/');
    const backslash = path.lastIndexOf('\\');
    return path.slice(0, Math.max(index, backslash));
  }

  /**
   * The key is only ever `saveImage`'s own shape — `YYYY-MM/<uuid>.<ext>` — so anything else is refused
   * before it reaches the filesystem. A stored URL is user-writable through the profile and gallery
   * endpoints, and `resolve` would happily walk `../../` out of the upload root and delete from there.
   */
  async deleteImage(url: string): Promise<void> {
    const key = this.localKeyOf(url);
    if (!key) return;
    const target = this.pathOf(key);
    if (!target) return;

    await rm(target, { force: true });

    // The copy hangs off the same stem, so freeing the original frees it too. `force` keeps this a
    // no-op for an upload that never got a thumbnail.
    const stem = key.slice(0, key.lastIndexOf('.'));
    if (!key.endsWith(`${THUMB_SUFFIX}.webp`)) {
      const thumb = this.pathOf(`${stem}${THUMB_SUFFIX}.webp`);
      if (thumb) await rm(thumb, { force: true });
    }
  }

  async byteLength(url: string): Promise<number | null> {
    const key = this.localKeyOf(url);
    const target = key ? this.pathOf(key) : null;
    if (!target) return null;

    try {
      const info = await stat(target);
      return info.size;
    } catch {
      return null;
    }
  }

  async thumbnailUrlFor(url: string): Promise<string | null> {
    const key = this.localKeyOf(url);
    if (!key || key.endsWith(`${THUMB_SUFFIX}.webp`)) return null;

    const candidate = `${key.slice(0, key.lastIndexOf('.'))}${THUMB_SUFFIX}.webp`;
    const target = this.pathOf(candidate);
    if (!target) return null;

    try {
      const info = await stat(target);
      return info.size > 0 ? `${UPLOAD_PATH_PREFIX}${candidate}` : null;
    } catch {
      return null;
    }
  }

  /**
   * A picture that predates the copy gets one made here, from the bytes already on disk, so a stored
   * URL reaches the same shape as a fresh upload. The seeder writes straight into the upload folder and
   * never passes through `saveImage`, which is why its avatars need this too.
   */
  async ensureThumbnail(url: string): Promise<string | null> {
    const existing = await this.thumbnailUrlFor(url);
    if (existing) return existing;

    const key = this.localKeyOf(url);
    if (!key || key.endsWith(`${THUMB_SUFFIX}.webp`)) return null;
    const target = this.pathOf(key);
    if (!target) return null;

    let buffer: Buffer;
    try {
      buffer = await readFile(target);
    } catch {
      return null;
    }

    const extension = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
    const contentType = Object.keys(EXTENSIONS).find((type) => EXTENSIONS[type] === extension);
    if (!contentType) return null;

    return (await this.makeThumbnail(buffer, key.slice(0, key.lastIndexOf('.')), contentType))?.url ?? null;
  }

  /**
   * Walks the upload root and keeps only keys `saveImage` could have written. Anything else — the shared
   * artwork under `uploads/seed`, a stray export someone dropped there — is not reported, so the caller
   * that deletes from this list can never reach it.
   */
  async listObjects(): Promise<StorageObject[]> {
    const found: StorageObject[] = [];

    const walk = async (dir: string, prefix: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const key = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name), key);
          continue;
        }
        if (!KEY_PATTERN.test(key)) continue;
        const info = await stat(join(dir, entry.name));
        found.push({ key, bytes: info.size, updatedAt: info.mtime });
      }
    };

    await walk(this.rootDir, '');
    return found;
  }

  /** One key from `listObjects`, checked against the same pattern a second time before any write. */
  async deleteObject(key: string): Promise<void> {
    if (!KEY_PATTERN.test(key)) return;
    const target = this.pathOf(key);
    if (!target) return;
    await rm(target, { force: true });
  }

  /** The key behind one of our own URLs, or null for anything that is not ours to touch. */
  private localKeyOf(url: string): string | null {
    if (!url.startsWith(UPLOAD_PATH_PREFIX)) return null;
    const key = decodeURIComponent(url.slice(UPLOAD_PATH_PREFIX.length));
    return KEY_PATTERN.test(key) ? key : null;
  }

  /** Resolve inside the upload root and refuse a path that escaped it. */
  private pathOf(key: string): string | null {
    const target = resolve(this.rootDir, key);
    return target.startsWith(this.rootDir + sep) ? target : null;
  }
}
