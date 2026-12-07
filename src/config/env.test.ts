/** Startup refusal of the Firebase Auth emulator setting in production (planning spec ff-accounts-and-sign-in-spec
 * §4.4, A16). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { refuseAuthEmulatorInProduction } from './env.js';

test('production with FIREBASE_AUTH_EMULATOR_HOST set refuses to start', () => {
  assert.throws(
    () => refuseAuthEmulatorInProduction({ NODE_ENV: 'production', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }),
    /FIREBASE_AUTH_EMULATOR_HOST must not be set in production/,
  );
});

test('production without the setting, or the setting outside production, starts', () => {
  assert.doesNotThrow(() => refuseAuthEmulatorInProduction({ NODE_ENV: 'production' }));
  assert.doesNotThrow(() => refuseAuthEmulatorInProduction({ NODE_ENV: 'production', FIREBASE_AUTH_EMULATOR_HOST: '' }));
  assert.doesNotThrow(() => refuseAuthEmulatorInProduction({ NODE_ENV: 'development', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }));
  assert.doesNotThrow(() => refuseAuthEmulatorInProduction({}));
});
