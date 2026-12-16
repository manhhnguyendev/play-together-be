import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
import { OrphanSweepService } from '../src/modules/uploads/orphan-sweep.service';
import { createTestApp, TEST_DEMO_PASSWORD, type TestApp } from './app.helper';

/**
 * `POST /uploads` writes bytes before the caller stores their URL, so every abandoned screen leaves a
 * file behind that still counts against its owner's quota. These tests age files by hand instead of
 * waiting out the grace window, and each one plants a driver-shaped file beside the things that must
 * survive — otherwise a sweep that deletes nothing would pass them all.
 */

const API = '/api/v2';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const uploadRoot = resolve(process.cwd(), process.env.UPLOAD_DIR ?? '.data/test-uploads');

const localPathOf = (url: string): string =>
  join(uploadRoot, decodeURIComponent(url.slice('/uploads/'.length)));

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** A picture the encoder cannot shrink, so the copy the driver makes survives long enough to be measured. */
const noisyPng = async (edge: number): Promise<Buffer> => {
  const raw = randomBytes(edge * edge * 3);
  return sharp(raw, { raw: { width: edge, height: edge, channels: 3 } }).png().toBuffer();
};

const ageHours = async (path: string, hours: number): Promise<void> => {
  const when = new Date(Date.now() - hours * 3_600_000);
  await utimes(path, when, when);
};

describe('Orphan upload sweep (e2e)', () => {
  let harness: TestApp;
  let http: ReturnType<typeof request>;
  let accessToken = '';
  let sweep: OrphanSweepService;

  beforeAll(async () => {
    harness = await createTestApp();
    await harness.seed();
    http = request(harness.app.getHttpServer());
    sweep = harness.app.get(OrphanSweepService);

    const login = await http
      .post(`${API}/auth/login`)
      .send({ email: 'demo.hirer1@playtogether.local', password: TEST_DEMO_PASSWORD })
      .expect(200);
    accessToken = login.body.accessToken as string;
  });

  afterAll(async () => {
    await harness.app.close();
  });

  /** Uploads through the real endpoint so the file carries the key shape the driver issued. */
  const upload = async (): Promise<{ url: string; thumbnailUrl: string | null }> => {
    const response = await http
      .post(`${API}/uploads`)
      .set(bearer(accessToken))
      .attach('file', await noisyPng(520), 'shot.png');
    expect(response.status).toBe(201);
    return response.body;
  };

  it('frees the bytes no row kept and leaves the ones a row still names', async () => {
    const kept = await upload();
    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: kept.url }).expect(200);
    const abandoned = await upload();

    await ageHours(localPathOf(kept.url), 48);
    await ageHours(localPathOf(abandoned.url), 48);
    if (abandoned.thumbnailUrl) await ageHours(localPathOf(abandoned.thumbnailUrl), 48);

    const result = await sweep.sweep();

    expect(result.graceHours).toBeGreaterThan(0);
    expect(result.deleted).toBeGreaterThanOrEqual(2);
    expect(result.freedBytes).toBeGreaterThan(0);
    expect(existsSync(localPathOf(kept.url))).toBe(true);
    expect(existsSync(localPathOf(abandoned.url))).toBe(false);
    if (abandoned.thumbnailUrl) {
      expect(existsSync(localPathOf(abandoned.thumbnailUrl))).toBe(false);
    }
    expect(kept.thumbnailUrl ? existsSync(localPathOf(kept.thumbnailUrl)) : true).toBe(true);
  });

  it('waits out the grace window before it calls a file abandoned', async () => {
    const fresh = await upload();
    const planted = await plantDriverShapedFile();

    const result = await sweep.sweep();

    expect(result.keptFresh).toBeGreaterThanOrEqual(1);
    expect(existsSync(localPathOf(fresh.url))).toBe(true);
    // Without this the assertion above could only mean the sweep never ran at all.
    expect(existsSync(planted)).toBe(false);
  });

  it('refuses to reach a path it never issued', async () => {
    const month = new Date().toISOString().slice(0, 7);
    const seedArt = join(uploadRoot, 'seed', 'zz-sweep-probe.jpg');
    const rogue = join(uploadRoot, month, 'planted-by-a-client.png');
    const shaped = join(uploadRoot, month, `${randomUUID()}.png`);

    await mkdir(join(uploadRoot, 'seed'), { recursive: true });
    await mkdir(join(uploadRoot, month), { recursive: true });
    try {
      for (const path of [seedArt, rogue, shaped]) {
        await writeFile(path, PNG);
        await ageHours(path, 48);
      }

      const result = await sweep.sweep();

      expect(result.scanned).toBeGreaterThan(0);
      expect(existsSync(seedArt)).toBe(true);
      expect(existsSync(rogue)).toBe(true);
      expect(existsSync(shaped)).toBe(false);
    } finally {
      await rm(seedArt, { force: true });
      await rm(rogue, { force: true });
      await rm(shaped, { force: true });
    }
  });

  it('runs once per its own cadence, not on every job tick', async () => {
    const first = await sweep.sweepIfDue();
    expect(first).not.toBeNull();
    expect(await sweep.sweepIfDue()).toBeNull();
  });

  const plantDriverShapedFile = async (): Promise<string> => {
    const month = new Date().toISOString().slice(0, 7);
    await mkdir(join(uploadRoot, month), { recursive: true });
    const path = join(uploadRoot, month, `${randomUUID()}.png`);
    await writeFile(path, PNG);
    await ageHours(path, 48);
    return path;
  };
});
