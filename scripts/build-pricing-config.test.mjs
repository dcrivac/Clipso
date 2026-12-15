// Run with: node --test scripts/build-pricing-config.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildConfig, parseDotEnv, renderModule } from './build-pricing-config.mjs';

const PRICES = {
  PADDLE_PRICE_STARTER_MONTH: 'pri_01aaa',
  PADDLE_PRICE_STARTER_YEAR: 'pri_01aab',
  PADDLE_PRICE_PRO_MONTH: 'pri_01bba',
  PADDLE_PRICE_PRO_YEAR: 'pri_01bbb',
  PADDLE_PRICE_ADVANCED_MONTH: 'pri_01cca',
  PADDLE_PRICE_ADVANCED_YEAR: 'pri_01ccb',
};

const sandbox = { PADDLE_ENVIRONMENT: 'sandbox', PADDLE_CLIENT_TOKEN: 'test_abc123', ...PRICES };

test('builds a sandbox config', () => {
  const config = buildConfig(sandbox);
  assert.equal(config.environment, 'sandbox');
  assert.equal(config.clientToken, 'test_abc123');
  assert.deepEqual(config.prices.pro, { month: 'pri_01bba', year: 'pri_01bbb' });
});

test('fails loudly when the environment is unset (no silent default)', () => {
  const { PADDLE_ENVIRONMENT, ...rest } = sandbox;
  assert.throws(() => buildConfig(rest), /PADDLE_ENVIRONMENT is not set/);
});

test('rejects an unknown environment', () => {
  assert.throws(() => buildConfig({ ...sandbox, PADDLE_ENVIRONMENT: 'live' }), /must be "sandbox" or "production"/);
});

test('rejects a live token in sandbox and a test token in production', () => {
  assert.throws(() => buildConfig({ ...sandbox, PADDLE_CLIENT_TOKEN: 'live_abc' }), /must start with "test_"/);
  assert.throws(
    () => buildConfig({ ...sandbox, PADDLE_ENVIRONMENT: 'production' }),
    /must start with "live_"/,
  );
});

test('refuses a server-side API key', () => {
  assert.throws(
    () => buildConfig({ ...sandbox, PADDLE_CLIENT_TOKEN: 'pdl_sdbx_apikey_xyz' }),
    /server-side API key/,
  );
});

test('lists every missing or malformed price ID', () => {
  const env = { ...sandbox, PADDLE_PRICE_PRO_YEAR: '', PADDLE_PRICE_ADVANCED_MONTH: 'price_123' };
  try {
    buildConfig(env);
    assert.fail('expected a throw');
  } catch (err) {
    assert.equal(err.problems.length, 2);
    assert.match(err.message, /PADDLE_PRICE_PRO_YEAR is not set/);
    assert.match(err.message, /PADDLE_PRICE_ADVANCED_MONTH must be a Paddle price ID/);
  }
});

test('parses .env files', () => {
  const env = parseDotEnv('# comment\nPADDLE_ENVIRONMENT=sandbox\nPADDLE_CLIENT_TOKEN="test_x"\n\nBAD LINE\n');
  assert.deepEqual(env, { PADDLE_ENVIRONMENT: 'sandbox', PADDLE_CLIENT_TOKEN: 'test_x' });
});

test('renders an importable module', async () => {
  const src = renderModule(buildConfig(sandbox));
  const mod = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  assert.equal(mod.PADDLE_CONFIG.environment, 'sandbox');
  assert.ok(Object.isFrozen(mod.PADDLE_CONFIG));
});
