import request from 'supertest';
import sharp from 'sharp';
import './low-upload-budget';
import { TEST_DEMO_PASSWORD, createTestApp, type TestApp } from './app.helper';

const API = '/api/v2';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * The route ceiling has its own file because a throttle is a shared budget: asserting it inside
 * `uploads.e2e-spec.ts` made every other case in that file compete for the same sixty seconds, and the
 * suite passed only while the tests happened to stay under the limit. `test/low-upload-budget.ts` sets a
 * tiny ceiling before the controller module is loaded, so this proves the guard without starving anything.
 */
describe('Upload rate limit (e2e)', () => {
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

  const send = async (index: number) =>
    http
      .post(`${API}/uploads`)
      .set(bearer(accessToken))
      .attach('file', await pngOf(index), { filename: `burst-${index}.png`, contentType: 'image/png' });

  /** A different picture each time, so nothing collapses onto one stored key. */
  const pngOf = async (seed: number): Promise<Buffer> => {
    const edge = 24;
    const raw = Buffer.alloc(edge * edge * 3);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * (seed + 3)) % 251;
    return sharp(raw, { raw: { width: edge, height: edge, channels: 3 } }).png().toBuffer();
  };

  it('accepts up to the ceiling and refuses the rest inside the same minute', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await send(i)).status);
    }

    const allowed = statuses.filter((s) => s === 201).length;
    expect(allowed).toBe(3);
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it('answers the refusal as a problem document, not an empty body', async () => {
    const image = await pngOf(9);
    const refusal = await http
      .post(`${API}/uploads`)
      .set(bearer(accessToken))
      .attach('file', image, { filename: 'late.png', contentType: 'image/png' });

    expect(refusal.status).toBe(429);
    expect(refusal.body.title ?? refusal.body.detail).toBeTruthy();
    expect(refusal.headers['content-type']).toContain('application/problem+json');
  });

  it('leaves other endpoints untouched while uploads are capped', async () => {
    const profile = await http.get(`${API}/users/me`).set(bearer(accessToken)).expect(200);
    expect(profile.body.id).toBeTruthy();
  });
});
