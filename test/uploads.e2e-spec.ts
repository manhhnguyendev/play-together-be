import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import sharp from 'sharp';
import { IMAGE_STORAGE, type ImageStorage } from '../src/common/storage/image-storage';
import { userImages } from '../src/db/schema';
import { createTestApp, TEST_CHARITY, TEST_DEMO_PASSWORD, type TestApp } from './app.helper';

const API = '/api/v2';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** A real 1x1 PNG — the storage layer checks magic bytes, so the fixture has to be honest about them. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x01]);
/** test/env.ts caps uploads at 1 MB; this is just over it. */
const TOO_LARGE = Buffer.alloc(1024 * 1024 + 64, 0x7f);
const STORED_URL = /^\/uploads\/\d{4}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;
const THUMB_URL = /^\/uploads\/\d{4}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-thumb\.webp$/;

/**
 * A picture the encoder cannot shrink: a flat colour collapses to a few hundred bytes, so the tests that
 * care about weight have to ship real noise.
 */
const noisyPng = async (edge: number): Promise<Buffer> => {
  const raw = randomBytes(edge * edge * 3);
  return sharp(raw, { raw: { width: edge, height: edge, channels: 3 } }).png().toBuffer();
};

describe('Image uploads (e2e)', () => {
  let harness: TestApp;
  let http: ReturnType<typeof request>;
  let accessToken = '';

  beforeAll(async () => {
    harness = await createTestApp();
    await harness.seed();
    http = request(harness.app.getHttpServer());

    const login = await http
      .post(`${API}/auth/login`)
      .send({ email: 'demo.hirer1@playtogether.local', password: TEST_DEMO_PASSWORD })
      .expect(200);
    accessToken = login.body.accessToken as string;
  });

  afterAll(async () => {
    await harness.app.close();
  });

  const upload = async (
    file: Buffer,
    expected?: number,
    options: { filename?: string; contentType?: string } = {},
  ) => {
    const response = await http
      .post(`${API}/uploads`)
      .set(bearer(accessToken))
      .attach('file', file, { filename: options.filename ?? 'photo.png', contentType: options.contentType ?? 'image/png' });
    if (expected !== undefined) expect(response.status).toBe(expected);
    return response;
  };

  it('rejects an anonymous upload', async () => {
    await http.post(`${API}/uploads`).attach('file', PNG, 'photo.png').expect(401);
  });

  it('writes the file to disk and serves the URL it returns', async () => {
    const response = await upload(PNG, 201);

    expect(response.body.url).toMatch(STORED_URL);
    expect(response.body).toMatchObject({ contentType: 'image/png', size: PNG.length });

    const served = await http.get(response.body.url).expect(200);
    expect(served.body).toBeInstanceOf(Buffer);
    expect(served.body.equals(PNG)).toBe(true);
    // Without this header helmet's default would stop the admin app and the web build from loading it.
    expect(served.headers['cross-origin-resource-policy']).toBe('cross-origin');

    const onDisk = resolve(process.cwd(), '.data/test-uploads', response.body.url.replace('/uploads/', ''));
    expect(existsSync(onDisk)).toBe(true);
  });

  it('accepts a JPEG by its bytes, not by the extension it was sent with', async () => {
    const response = await upload(JPEG_HEADER, 201, { filename: 'avatar.jpg', contentType: 'image/jpeg' });
    expect(response.body.contentType).toBe('image/jpeg');
    expect(response.body.url.endsWith('.jpg')).toBe(true);
  });

  it('rejects a file that claims to be an image but is not one', async () => {
    const response = await upload(Buffer.from('this is a text file, not a picture'), 422);
    expect(response.body.code).toBe('unsupported_image_type');
  });

  it('rejects a non-image content type', async () => {
    const response = await upload(Buffer.from('echo off'), undefined, { filename: 'script.bat', contentType: 'application/x-msdownload' });
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('unsupported_image_type');
  });

  it('rejects a file over the configured cap', async () => {
    const response = await upload(TOO_LARGE, 422, { filename: 'huge.png' });
    expect(response.body.code).toBe('image_too_large');
  });

  it('rejects a request that carries no file part', async () => {
    const response = await http.post(`${API}/uploads`).set(bearer(accessToken)).field('note', 'no file here').expect(400);
    expect(response.body.code).toBe('no_file_uploaded');
  });

  it('stores the returned path as an avatar and as a gallery image', async () => {
    const { body } = await upload(PNG, 201);

    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: body.url }).expect(200);
    const profile = await http.get(`${API}/users/me`).set(bearer(accessToken)).expect(200);
    expect(profile.body.avatarUrl).toBe(body.url);

    const image = await http.post(`${API}/users/me/images`).set(bearer(accessToken)).send({ url: body.url }).expect(201);
    expect(image.body.url).toBe(body.url);
  });

  it('still rejects the base64 blob the app used to inline', async () => {
    // Control for the bug this endpoint exists to fix: a data URI is not a URL, and it used to be
    // what the mobile app sent, rejected by validation and reported to the user as a dead button.
    const dataUri = `data:image/png;base64,${PNG.toString('base64')}`;
    const response = await http
      .patch(`${API}/users/me`)
      .set(bearer(accessToken))
      .send({ avatarUrl: dataUri })
      .expect(400);
    expect(response.body.code).toBe('validation_failed');
  });

  it('releases the bytes when the owner deletes that gallery image', async () => {
    const { body: stored } = await upload(PNG, 201);
    const image = await http.post(`${API}/users/me/images`).set(bearer(accessToken)).send({ url: stored.url }).expect(201);
    const onDisk = resolve(process.cwd(), '.data/test-uploads', stored.url.replace('/uploads/', ''));

    await http.delete(`${API}/users/me/images/${image.body.id}`).set(bearer(accessToken)).expect(204);

    expect(existsSync(onDisk)).toBe(false);
    await http.get(stored.url).expect(404);
  });

  it('keeps bytes that another row still shows', async () => {
    // The gallery entry and the avatar point at one file. Dropping the gallery row must not blank the
    // avatar, which is the failure a plain unlink-on-delete would cause.
    const { body: stored } = await upload(PNG, 201);
    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: stored.url }).expect(200);
    const image = await http.post(`${API}/users/me/images`).set(bearer(accessToken)).send({ url: stored.url }).expect(201);
    const onDisk = resolve(process.cwd(), '.data/test-uploads', stored.url.replace('/uploads/', ''));

    await http.delete(`${API}/users/me/images/${image.body.id}`).set(bearer(accessToken)).expect(204);

    expect(existsSync(onDisk)).toBe(true);
    await http.get(stored.url).expect(200);
  });

  it('frees the avatar bytes once nothing shows them any more', async () => {
    const { body: stored } = await upload(PNG, 201);
    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: stored.url }).expect(200);
    const onDisk = resolve(process.cwd(), '.data/test-uploads', stored.url.replace('/uploads/', ''));
    expect(existsSync(onDisk)).toBe(true);

    const { body: replacement } = await upload(PNG, 201);
    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: replacement.url }).expect(200);

    expect(existsSync(onDisk)).toBe(false);
    await http.get(stored.url).expect(404);
    await http.get(replacement.url).expect(200);
  });

  it('leaves an external avatar alone when it is replaced', async () => {
    // A Google picture is not ours to delete: the driver only knows paths it issued itself.
    const external = 'https://lh3.googleusercontent.com/a/abcdef';
    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: external }).expect(200);
    const { body: mine } = await upload(PNG, 201);
    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: mine.url }).expect(200);

    await http.patch(`${API}/users/me`).set(bearer(accessToken)).send({ avatarUrl: external }).expect(200);
    const profile = await http.get(`${API}/users/me`).set(bearer(accessToken)).expect(200);
    expect(profile.body.avatarUrl).toBe(external);
  });

  it('makes a grid copy of a picture that needs one', async () => {
    const big = await noisyPng(520);
    const { body } = await upload(big, 201, { filename: 'poster.png' });

    expect(body.thumbnailUrl).toMatch(THUMB_URL);
    expect(body.thumbnailSize).toBeGreaterThan(0);
    expect(body.thumbnailSize).toBeLessThan(body.size);

    const served = await http.get(body.thumbnailUrl).expect(200);
    expect(served.headers['content-type']).toContain('image/webp');
    expect(served.body.length).toBe(body.thumbnailSize);

    const meta = await sharp(served.body).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(320);
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeGreaterThan(0);
  });

  it('leaves a picture that is already small without a copy', async () => {
    const { body } = await upload(PNG, 201, { filename: 'dot.png' });
    expect(body.thumbnailUrl).toBeNull();
    expect(body.thumbnailSize).toBe(0);
  });

  it('refuses to push one account past its byte ceiling', async () => {
    // test/env.ts sets MAX_USER_STORE_MB to 2, and each of these is ~0.8 MB of incompressible pixels.
    const chunk = await noisyPng(520);
    const urls: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { body } = await upload(chunk, 201, { filename: `heavy-${i}.png` });
      urls.push(body.url);
    }

    await http.post(`${API}/users/me/images`).set(bearer(accessToken)).send({ url: urls[0] }).expect(201);
    await http.post(`${API}/users/me/images`).set(bearer(accessToken)).send({ url: urls[1] }).expect(201);

    const refusal = await http
      .post(`${API}/users/me/images`)
      .set(bearer(accessToken))
      .send({ url: urls[2] });
    expect(refusal.status).toBe(422);
    expect(refusal.body.code).toBe('storage_quota_exceeded');
    expect(refusal.body.details).toMatchObject({ maxBytes: 2 * 1024 * 1024 });

    const profile = await http.get(`${API}/users/me`).set(bearer(accessToken)).expect(200);
    const stored = profile.body.images.filter((image: { url: string }) => urls.includes(image.url));
    expect(stored).toHaveLength(2);
  });

  it('costs nothing to show a picture this server does not host', async () => {
    const external = 'https://cdn.example.org/gallery/scene.jpg';
    const response = await http
      .post(`${API}/users/me/images`)
      .set(bearer(accessToken))
      .send({ url: external })
      .expect(201);
    expect(response.body.url).toBe(external);
  });

  it('measures gallery rows written before the size column existed', async () => {
    const { body: stored } = await upload(PNG, 201, { filename: 'legacy.png' });
    const me = await http.get(`${API}/users/me`).set(bearer(accessToken)).expect(200);

    // Exactly what the old code left behind: a row pointing at real bytes with nothing counted.
    await harness.db
      .insert(userImages)
      .values({ userId: me.body.id, url: stored.url, size: 0 })
      .returning({ id: userImages.id });

    const next = await upload(await noisyPng(300), 201, { filename: 'after-legacy.png' });
    await http.post(`${API}/users/me/images`).set(bearer(accessToken)).send({ url: next.body.url }).expect(201);

    const [repaired] = await harness.db
      .select({ size: userImages.size })
      .from(userImages)
      .where(and(eq(userImages.userId, me.body.id), eq(userImages.url, stored.url)));
    expect(repaired.size).toBe(PNG.length);
  });

  it('stores the grid copy beside a new avatar', async () => {
    const { body: stored } = await upload(await noisyPng(520), 201, { filename: 'face.png' });

    const profile = await http
      .patch(`${API}/users/me`)
      .set(bearer(accessToken))
      .send({ avatarUrl: stored.url })
      .expect(200);

    expect(profile.body.avatarUrl).toBe(stored.url);
    expect(profile.body.avatarThumbUrl).toMatch(THUMB_URL);
  });

  it('leaves the avatar copy null when the picture is not ours', async () => {
    const external = 'https://lh3.googleusercontent.com/a/default-user';
    const profile = await http
      .patch(`${API}/users/me`)
      .set(bearer(accessToken))
      .send({ avatarUrl: external })
      .expect(200);

    expect(profile.body.avatarUrl).toBe(external);
    expect(profile.body.avatarThumbUrl).toBeNull();
  });

  it('gives a charity logo its copy and frees both files when it is replaced', async () => {
    const charityLogin = await http
      .post(`${API}/auth/login`)
      .send({ email: TEST_CHARITY.email, password: TEST_CHARITY.password })
      .expect(200);
    const asCharity = bearer(charityLogin.body.accessToken as string);

    const { body: logo } = await upload(await noisyPng(480), 201, { filename: 'logo.png' });
    const updated = await http
      .patch(`${API}/me/charity`)
      .set(asCharity)
      .send({ organizationName: 'Quỹ Vì Cộng Đồng', avatarUrl: logo.url })
      .expect(200);

    expect(updated.body.avatarUrl).toBe(logo.url);
    expect(updated.body.avatarThumbUrl).toMatch(THUMB_URL);

    const folder = '.data/test-uploads';
    const month = logo.url.split('/')[2];
    const stem = logo.url.split('/')[3].replace('.png', '');
    expect(existsSync(resolve(process.cwd(), folder, month, `${stem}.png`))).toBe(true);

    const { body: replacement } = await upload(await noisyPng(360), 201, { filename: 'logo-2.png' });
    await http.patch(`${API}/me/charity`).set(asCharity).send({ avatarUrl: replacement.url }).expect(200);

    // Both files of the outgoing logo go: the original and the copy made next to it.
    expect(existsSync(resolve(process.cwd(), folder, month, `${stem}.png`))).toBe(false);
    expect(existsSync(resolve(process.cwd(), folder, month, `${stem}-thumb.webp`))).toBe(false);
    expect(existsSync(resolve(process.cwd(), folder, replacement.url.split('/')[2], replacement.url.split('/')[3]))).toBe(true);
  });

  it('refuses to make a copy of a path it never issued', async () => {
    // `npm run db:thumbs` walks a column a client wrote, so the driver — not the caller — decides what
    // counts as one of its own keys. A missing file would answer null anyway, so the discriminating case
    // is a real, copy-worthy picture sitting at a name `saveImage` could never have produced.
    const storage = harness.app.get<ImageStorage>(IMAGE_STORAGE);
    const root = resolve(process.cwd(), '.data/test-uploads');
    await mkdir(join(root, '2026-11'), { recursive: true });
    const planted = join(root, '2026-11', 'planted-by-a-client.png');
    const copy = `${planted.replace(/\.png$/, '')}-thumb.webp`;
    // Cleared first as well as last: a run that failed between the two would otherwise make the next
    // one fail for a leftover rather than for the code under test.
    await rm(planted, { force: true });
    await rm(copy, { force: true });

    const bytes = await noisyPng(500);
    await writeFile(planted, bytes);
    // Control for the refusal below: the file is real and big enough that "not worth a copy" cannot
    // explain a null — only the key shape can.
    expect((await sharp(bytes).metadata()).width).toBe(500);

    try {
      const refused: string[] = [];
      for (const url of [
        '/uploads/2026-11/planted-by-a-client.png',
        '/uploads/seed/avatar-01.jpg',
        '/uploads/2026-11/../../.env',
        'https://cdn.example.org/gallery/scene.jpg',
      ]) {
        if ((await storage.ensureThumbnail(url)) !== null) refused.push(url);
      }
      expect(existsSync(copy)).toBe(false);
      expect(refused).toEqual([]);
    } finally {
      await rm(planted, { force: true });
      await rm(copy, { force: true });
    }
  });

  it('answers with the copy it already made rather than making a second one', async () => {
    const storage = harness.app.get<ImageStorage>(IMAGE_STORAGE);
    const { body } = await upload(await noisyPng(460), 201, { filename: 'already.png' });

    expect(await storage.ensureThumbnail(body.thumbnailUrl as string)).toBeNull();
    expect(await storage.ensureThumbnail(body.url)).toBe(body.thumbnailUrl);
  });

  it('makes the copy for a picture stored without one', async () => {
    const storage = harness.app.get<ImageStorage>(IMAGE_STORAGE);
    const { body } = await upload(await noisyPng(500), 201, { filename: 'no-copy.png' });

    // Exactly the state of a row written before the pipeline existed: bytes on disk, nothing beside them.
    await rm(resolve(process.cwd(), '.data/test-uploads', (body.thumbnailUrl as string).replace('/uploads/', '')), {
      force: true,
    });
    expect(await storage.thumbnailUrlFor(body.url)).toBeNull();

    const made = await storage.ensureThumbnail(body.url);
    expect(made).toMatch(THUMB_URL);
    const served = await http.get(made as string).expect(200);
    expect(served.headers['content-type']).toContain('image/webp');
    const meta = await sharp(served.body).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(320);
  });

});
