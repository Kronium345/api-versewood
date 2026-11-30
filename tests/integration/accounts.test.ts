import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { accountLibrarySchema, errorEnvelopeSchema } from '../../src/contracts/v1.js';
import { MemoryAuthGateway } from '../../src/modules/accounts/auth.js';
import { MemoryAccountRepository } from '../../src/modules/accounts/repository.js';
import { AccountService } from '../../src/modules/accounts/service.js';
import { buildTestApp, captureLogger } from '../helpers.js';

const ALICE = 'alice-token-0123456789abcdef';
const BOB = 'bob-token-0123456789abcdefgh';

async function setup() {
  const repo = new MemoryAccountRepository(() => new Date('2026-12-01T12:00:00Z'));
  const auth = new MemoryAuthGateway({ [ALICE]: 'user-alice', [BOB]: 'user-bob' });
  const { log, lines } = captureLogger();
  const accounts = new AccountService(repo, auth, log);
  const { app } = await buildTestApp({ accounts, log });
  return { app, repo, auth, lines };
}

const as = (token: string) => ({ Authorization: `Bearer ${token}` });

function expectError(res: request.Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(errorEnvelopeSchema.safeParse(res.body).success).toBe(true);
  expect(res.body.error.code).toBe(code);
  expect(res.headers['cache-control']).toBe('no-store');
}

const progress = (sceneId: string, updatedAt: string) => ({ contentVersion: 1, sceneId, completed: false, updatedAt });

describe('account routes', () => {
  it('answers 503 when accounts are not configured (fixtures mode)', async () => {
    const { app } = await buildTestApp();
    expectError(await request(app).get('/v1/me/library').set(as(ALICE)), 503, 'ACCOUNTS_UNAVAILABLE');
    expectError(await request(app).delete('/v1/account').set(as(ALICE)), 503, 'ACCOUNTS_UNAVAILABLE');
  });

  it('rejects missing, malformed and unknown tokens with 401', async () => {
    const { app } = await setup();
    expectError(await request(app).get('/v1/me/library'), 401, 'UNAUTHENTICATED');
    expectError(await request(app).get('/v1/me/library').set('Authorization', 'Basic abc'), 401, 'UNAUTHENTICATED');
    expectError(await request(app).get('/v1/me/library').set(as('forged-token-000000000000')), 401, 'UNAUTHENTICATED');
  });

  it('starts empty, then saves progress and bookmarks per user', async () => {
    const { app } = await setup();
    const empty = await request(app).get('/v1/me/library').set(as(ALICE));
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ data: { progress: [], bookmarks: [] } });

    const put = await request(app).put('/v1/me/progress/peace-in-the-storm').set(as(ALICE)).send(progress('scene-2', '2026-12-01T10:00:00.000Z'));
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ data: { saved: true } });
    expect((await request(app).put('/v1/me/bookmarks/peace-in-the-storm').set(as(ALICE))).status).toBe(204);

    const lib = await request(app).get('/v1/me/library').set(as(ALICE));
    expect(accountLibrarySchema.safeParse(lib.body.data).success).toBe(true);
    expect(lib.body.data.progress).toEqual([{ storyId: 'peace-in-the-storm', ...progress('scene-2', '2026-12-01T10:00:00.000Z') }]);
    expect(lib.body.data.bookmarks.map((b: { storyId: string }) => b.storyId)).toEqual(['peace-in-the-storm']);

    // Bob can't see Alice's rows.
    expect((await request(app).get('/v1/me/library').set(as(BOB))).body.data).toEqual({ progress: [], bookmarks: [] });
  });

  it('keeps the newer progress (an offline device cannot roll another back)', async () => {
    const { app } = await setup();
    const url = '/v1/me/progress/peace-in-the-storm';
    await request(app).put(url).set(as(ALICE)).send(progress('scene-3', '2026-12-01T11:00:00.000Z'));
    const older = await request(app).put(url).set(as(ALICE)).send(progress('scene-1', '2026-12-01T09:00:00.000Z'));
    expect(older.body).toEqual({ data: { saved: false } });
    const lib = await request(app).get('/v1/me/library').set(as(ALICE));
    expect(lib.body.data.progress[0].sceneId).toBe('scene-3');
  });

  it('validates the story id and body', async () => {
    const { app } = await setup();
    expectError(await request(app).put('/v1/me/progress/Not_A_Slug').set(as(ALICE)).send(progress('s', '2026-12-01T10:00:00.000Z')), 400, 'BAD_REQUEST');
    expectError(await request(app).put('/v1/me/progress/peace-in-the-storm').set(as(ALICE)).send({ sceneId: 's' }), 400, 'BAD_REQUEST');
    expectError(
      await request(app).put('/v1/me/progress/peace-in-the-storm').set(as(ALICE)).send({ ...progress('s', '2026-12-01T10:00:00.000Z'), userId: 'user-bob' }),
      400,
      'BAD_REQUEST',
    );
  });

  it('removes a bookmark', async () => {
    const { app } = await setup();
    await request(app).put('/v1/me/bookmarks/the-lost-sheep').set(as(ALICE));
    expect((await request(app).delete('/v1/me/bookmarks/the-lost-sheep').set(as(ALICE))).status).toBe(204);
    expect((await request(app).get('/v1/me/library').set(as(ALICE))).body.data.bookmarks).toEqual([]);
  });

  it('deletes the account: rows and auth user gone, the token stops working, nothing personal logged', async () => {
    const { app, repo, auth, lines } = await setup();
    await request(app).put('/v1/me/bookmarks/the-lost-sheep').set(as(ALICE));
    await request(app).put('/v1/me/progress/the-lost-sheep').set(as(ALICE)).send(progress('s', '2026-12-01T10:00:00.000Z'));

    expect((await request(app).delete('/v1/account').set(as(ALICE))).status).toBe(204);
    expect(repo.progress.has('user-alice') || repo.bookmarks.has('user-alice')).toBe(false);
    expect(auth.deleted).toEqual(['user-alice']);
    expectError(await request(app).get('/v1/me/library').set(as(ALICE)), 401, 'UNAUTHENTICATED');
    expect(lines.join('\n')).not.toMatch(/user-alice|alice-token/);
  });
});
