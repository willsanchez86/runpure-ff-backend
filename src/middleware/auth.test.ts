/** What the token check logs (owner, 2026-12-03): the reason for every 401, and nothing private. No Firebase, no database. */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import { createAuthenticate, refusalFields, type AuthDeps } from './auth.js';

const original = console.error;
let lines: string[] = [];
beforeEach(() => {
  lines = [];
  console.error = (line: string) => void lines.push(line);
});
afterEach(() => {
  console.error = original;
});

/** Runs the middleware once and returns the status it answered. */
async function answer(header: string | undefined, deps?: AuthDeps): Promise<number | undefined> {
  let status: number | undefined;
  const res = { status: (code: number) => ((status = code), res), json: () => res } as unknown as Response;
  const next = (() => assert.fail('a refused request must not go on')) as NextFunction;
  await createAuthenticate(deps)({ get: () => header } as unknown as Request, res, next);
  return status;
}

const refusing = (error: unknown): AuthDeps => ({
  authDisabled: false,
  verifyToken: () => Promise.reject(error),
  findAccount: () => assert.fail('a refused token must not reach the database'),
});
const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

test('a missing token is 401 and logged', async () => {
  assert.equal(await answer(undefined, refusing(new Error('unused'))), 401);
  assert.deepEqual(events().map((line) => line.event), ['auth.token_missing']);
});

test('a token from another Firebase project is named as that, without quoting it', async () => {
  const error = Object.assign(new Error('Firebase ID token has incorrect "aud" (audience) claim. Expected "ours" but got "private".'), { code: 'auth/argument-error' });
  assert.equal(await answer('Bearer private-token', refusing(error)), 401);
  assert.equal(events()[0]!.reason, 'wrong_firebase_project');
  assert.equal(events()[0]!.code, 'auth/argument-error');
  assert.doesNotMatch(lines.join(), /private|ours/);
});

test('a broken service-account key is logged as a setup failure, never quoted', async (context) => {
  const saved = process.env.FIREBASE_SERVICE_ACCOUNT;
  context.after(() => {
    if (saved === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT;
    else process.env.FIREBASE_SERVICE_ACCOUNT = saved;
  });
  for (const key of ['', 'private-not-json', '{"project_id":"private"}']) {
    lines = [];
    process.env.FIREBASE_SERVICE_ACCOUNT = key;
    assert.equal(await answer('Bearer private-token'), 401);
    assert.deepEqual(events().map((line) => line.event), ['auth.firebase_setup_failed', 'auth.token_refused']);
    assert.doesNotMatch(lines.join(), /private/);
  }
});

test('odd errors give fixed words only', () => {
  for (const error of [undefined, null, 'private', new Error('private'), { code: 'private value', message: 42 }]) {
    assert.deepEqual(refusalFields(error), { code: null, reason: 'other' });
  }
});
