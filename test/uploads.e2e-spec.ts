import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { createTestApp, TEST_DEMO_PASSWORD, type TestApp } from './app.helper';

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

  /** Uploads this suite was allowed to store, which is what the per-minute ceiling counts. */
  let accepted = 0;
  const UPLOADS_PER_MINUTE = 20;

  const upload = async (
    file: Buffer,
    expected?: number,
    options: { filename?: string; contentType?: string } = {},
  ) => {
    const response = await http
      .post(`${API}/uploads`)
      .set(bearer(accessToken))
      .attach('file', file, { filename: options.filename ?? 'photo.png', contentType: options.contentType ?? 'image/png' });
    if (response.status < 400) accepted += 1;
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

  it('caps how many uploads one client may push in a minute', async () => {
    // Declared last on purpose: the window is 60 seconds, and every earlier case in this file already
    // spent from it — the counter below is the honest total, not just this loop.
    let rejected: number | null = null;
    for (let i = 0; i < 24 && rejected === null; i += 1) {
      const response = await upload(PNG, undefined, { filename: `burst-${i}.png` });
      if (response.status === 429) rejected = accepted + 1;
    }
    expect(rejected).not.toBeNull();
    expect(accepted).toBeLessThanOrEqual(UPLOADS_PER_MINUTE);
    // The refusal has to read as a problem document like every other error, or the app shows a blank toast.
    const refusal = await upload(PNG, undefined, { filename: 'burst-after.png' });
    expect(refusal.status).toBe(429);
    expect(refusal.body.code ?? refusal.body.error).toBeTruthy();
  });
});
