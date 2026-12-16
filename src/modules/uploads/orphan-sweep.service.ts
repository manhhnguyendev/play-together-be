import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { DB, type AppDatabase } from '../../common/database/database.module';
import { IMAGE_STORAGE, type ImageStorage } from '../../common/storage/image-storage';
import { UPLOAD_PATH_PREFIX } from '../../common/storage/local-image.storage';
import { charities, userImages, users } from '../../db/schema';

/**
 * Frees uploaded bytes no row points at.
 *
 * `POST /uploads` writes the file before the caller decides where the URL goes, so a person who picks a
 * picture and then leaves the screen keeps their storage occupied forever. The quota counts those bytes
 * against their owner, which turns abandoned uploads into a wall the person cannot see or remove. This
 * reads the six columns that can hold a stored picture and deletes what nothing references.
 *
 * Two limits keep it safe: only keys the driver itself could have issued are ever listed (so the artwork
 * the seeder shares across accounts is out of reach), and only files older than the grace window. A fresh
 * orphan is usually a request that is still being typed, and deleting it would cost the person their pick.
 */

export interface OrphanSweepResult {
  /** Objects the storage reported in the driver's own key shape. */
  scanned: number;
  deleted: number;
  freedBytes: number;
  /** Too young to be called abandoned; a second pass after the grace window re-tests them. */
  keptFresh: number;
  graceHours: number;
}

const EMPTY: OrphanSweepResult = { scanned: 0, deleted: 0, freedBytes: 0, keptFresh: 0, graceHours: 0 };

@Injectable()
export class OrphanSweepService {
  private readonly logger = new Logger(OrphanSweepService.name);
  private lastRunAt = 0;

  constructor(
    @Inject(DB) private readonly db: AppDatabase,
    @Inject(IMAGE_STORAGE) private readonly storage: ImageStorage,
    private readonly config: ConfigService,
  ) {}

  /**
   * Runs a pass only once per `ORPHAN_SWEEP_MINUTES`; the job tick is far more frequent than a disk sweep
   * needs. Returns null when this tick had nothing to do.
   */
  async sweepIfDue(now = Date.now()): Promise<OrphanSweepResult | null> {
    const minutes = this.config.get<number>('ORPHAN_SWEEP_MINUTES') ?? 60;
    if (minutes <= 0) return null;
    if (now - this.lastRunAt < minutes * 60_000) return null;
    this.lastRunAt = now;
    return this.sweep(now);
  }

  async sweep(now = Date.now()): Promise<OrphanSweepResult> {
    const graceHours = this.config.get<number>('ORPHAN_UPLOAD_TTL_HOURS') ?? 24;
    if (graceHours <= 0) return { ...EMPTY, graceHours: 0 };

    const objects = await this.storage.listObjects();
    if (objects.length === 0) return { ...EMPTY, graceHours };

    const referenced = await this.referencedKeys();
    const cutoff = now - graceHours * 3_600_000;
    const result: OrphanSweepResult = { scanned: objects.length, deleted: 0, freedBytes: 0, keptFresh: 0, graceHours };

    for (const object of objects) {
      if (referenced.has(object.key)) continue;
      if (object.updatedAt.getTime() > cutoff) {
        result.keptFresh += 1;
        continue;
      }
      await this.storage.deleteObject(object.key);
      result.deleted += 1;
      result.freedBytes += object.bytes;
    }

    if (result.deleted > 0) {
      this.logger.log(
        `orphan uploads: deleted ${result.deleted} file(s), freed ${result.freedBytes} bytes ` +
          `(grace ${graceHours}h, ${result.keptFresh} kept as too recent)`,
      );
    }
    return result;
  }

  /** Keys still named by a row. A URL this driver did not issue simply never appears in the key list. */
  private async referencedKeys(): Promise<Set<string>> {
    const rows = await this.db
      .select({
        avatar: users.avatarUrl,
        avatarThumb: users.avatarThumbUrl,
        image: userImages.url,
        imageThumb: userImages.thumbUrl,
      })
      .from(users)
      .leftJoin(userImages, eq(userImages.userId, users.id));

    const charityRows = await this.db
      .select({ avatar: charities.avatarUrl, avatarThumb: charities.avatarThumbUrl })
      .from(charities);

    const keys = new Set<string>();
    const add = (url: string | null | undefined): void => {
      if (!url || !url.startsWith(UPLOAD_PATH_PREFIX)) return;
      keys.add(decodeURIComponent(url.slice(UPLOAD_PATH_PREFIX.length)));
    };

    for (const row of rows) {
      add(row.avatar);
      add(row.avatarThumb);
      add(row.image);
      add(row.imageThumb);
    }
    for (const row of charityRows) {
      add(row.avatar);
      add(row.avatarThumb);
    }
    return keys;
  }
}
