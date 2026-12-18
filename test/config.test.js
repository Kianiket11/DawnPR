import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('defaults to fixture mode with default numeric values', () => {
  const config = loadConfig({});
  assert.equal(config.mode, 'fixture');
  assert.equal(config.maxRepairAttempts, 2);
  assert.equal(config.maxChangedFiles, 3);
  assert.equal(config.maxChangedLines, 100);
  assert.equal(config.sonarqubeHost, undefined);
  assert.equal(config.sonarqubeToken, undefined);
  assert.equal(config.githubToken, undefined);
  assert.equal(Object.isFrozen(config), true);
});

test('fixture mode completely ignores credentials and SONARQUBE_HOST even when supplied', () => {
  const config = loadConfig({
    DAWNPR_MODE: 'fixture',
    SONARQUBE_HOST: 'https://sonar.example.com',
    SONARQUBE_TOKEN: 'sqp_some_secret',
    GITHUB_TOKEN: 'ghp_some_secret'
  });
  assert.equal(config.mode, 'fixture');
  assert.equal(config.sonarqubeHost, undefined);
  assert.equal(config.sonarqubeToken, undefined);
  assert.equal(config.githubToken, undefined);
});

test('empty environment values use defaults for mode and numeric limits', () => {
  const config = loadConfig({
    DAWNPR_MODE: '',
    DAWNPR_MAX_REPAIR_ATTEMPTS: '',
    DAWNPR_MAX_CHANGED_FILES: '',
    DAWNPR_MAX_CHANGED_LINES: ''
  });
  assert.equal(config.mode, 'fixture');
  assert.equal(config.maxRepairAttempts, 2);
  assert.equal(config.maxChangedFiles, 3);
  assert.equal(config.maxChangedLines, 100);
});

test('valid overrides in fixture mode', () => {
  const config = loadConfig({
    DAWNPR_MODE: 'fixture',
    DAWNPR_MAX_REPAIR_ATTEMPTS: '5',
    DAWNPR_MAX_CHANGED_FILES: '10',
    DAWNPR_MAX_CHANGED_LINES: '500'
  });
  assert.equal(config.maxRepairAttempts, 5);
  assert.equal(config.maxChangedFiles, 10);
  assert.equal(config.maxChangedLines, 500);
});

test('rejects invalid modes', () => {
  assert.throws(() => {
    loadConfig({ DAWNPR_MODE: 'invalid-mode' });
  }, /Invalid execution mode/);
});

test('rejects invalid numeric values (non-string, non-numeric, negative, zero, floats, scientific notation, hex, spaces)', () => {
  assert.throws(() => {
    loadConfig({ DAWNPR_MAX_REPAIR_ATTEMPTS: 5 });
  }, /Invalid DAWNPR_MAX_REPAIR_ATTEMPTS/);

  const invalidValues = ['abc', '-1', '0', '3.5', 'NaN', '1e2', '0x10', '12 34', ' 123', '123 '];
  for (const val of invalidValues) {
    assert.throws(() => {
      loadConfig({ DAWNPR_MAX_REPAIR_ATTEMPTS: val });
    }, /Invalid DAWNPR_MAX_REPAIR_ATTEMPTS/);
    assert.throws(() => {
      loadConfig({ DAWNPR_MAX_CHANGED_FILES: val });
    }, /Invalid DAWNPR_MAX_CHANGED_FILES/);
    assert.throws(() => {
      loadConfig({ DAWNPR_MAX_CHANGED_LINES: val });
    }, /Invalid DAWNPR_MAX_CHANGED_LINES/);
  }
});

test('rejects unsafe integers above Number.MAX_SAFE_INTEGER', () => {
  const unsafeVal = String(Number.MAX_SAFE_INTEGER + 1);
  assert.throws(() => {
    loadConfig({ DAWNPR_MAX_REPAIR_ATTEMPTS: unsafeVal });
  }, /Invalid DAWNPR_MAX_REPAIR_ATTEMPTS/);
});

test('accepts valid Number.MAX_SAFE_INTEGER', () => {
  const maxSafeVal = String(Number.MAX_SAFE_INTEGER);
  const config = loadConfig({ DAWNPR_MAX_REPAIR_ATTEMPTS: maxSafeVal });
  assert.equal(config.maxRepairAttempts, Number.MAX_SAFE_INTEGER);
});

test('live mode succeeds when all valid credentials and https host are provided', () => {
  const config = loadConfig({
    DAWNPR_MODE: 'live',
    SONARQUBE_HOST: 'https://sonarcloud.io',
    SONARQUBE_TOKEN: 'sqp_12345',
    GITHUB_TOKEN: 'ghp_abcdef'
  });
  assert.equal(config.mode, 'live');
  assert.equal(config.sonarqubeHost, 'https://sonarcloud.io/');
  assert.equal(config.sonarqubeToken, 'sqp_12345');
  assert.equal(config.githubToken, 'ghp_abcdef');
  assert.equal(Object.isFrozen(config), true);
});

test('live mode rejects missing, empty, or whitespace-only credentials and host values', () => {
  const baseEnv = {
    DAWNPR_MODE: 'live',
    SONARQUBE_HOST: 'https://sonarcloud.io',
    SONARQUBE_TOKEN: 'sqp_12345',
    GITHUB_TOKEN: 'ghp_abcdef'
  };

  const fields = ['SONARQUBE_HOST', 'SONARQUBE_TOKEN', 'GITHUB_TOKEN'];
  const badValues = [undefined, '', '   ', '\t\n'];

  for (const field of fields) {
    for (const val of badValues) {
      const env = { ...baseEnv, [field]: val };
      assert.throws(() => {
        loadConfig(env);
      }, new RegExp(`Missing or invalid ${field}`));
    }
  }
});

test('live mode rejects invalid host URLs, non-https protocols, and embedded credentials', () => {
  const baseEnv = {
    DAWNPR_MODE: 'live',
    SONARQUBE_TOKEN: 'sqp_12345',
    GITHUB_TOKEN: 'ghp_abcdef'
  };

  // Invalid URL format
  assert.throws(() => {
    loadConfig({ ...baseEnv, SONARQUBE_HOST: 'not-a-url' });
  }, /Invalid SONARQUBE_HOST URL/);

  // Non-HTTPS protocol
  assert.throws(() => {
    loadConfig({ ...baseEnv, SONARQUBE_HOST: 'http://sonarcloud.io' });
  }, /Invalid SONARQUBE_HOST URL protocol/);

  // Embedded username/password
  assert.throws(() => {
    loadConfig({ ...baseEnv, SONARQUBE_HOST: 'https://user:pass@sonarcloud.io' });
  }, /Invalid SONARQUBE_HOST URL credentials/);
});

test('never exposes credential values in errors', () => {
  const secretToken = 'sqp_super_secret_token_12345';

  assert.throws(
    () => loadConfig({
      DAWNPR_MODE: 'live',
      SONARQUBE_HOST: 'https://sonarcloud.io',
      SONARQUBE_TOKEN: secretToken,
      GITHUB_TOKEN: ''
    }),
    (err) => {
      assert.match(err.message, /GITHUB_TOKEN/);
      assert.ok(!err.message.includes(secretToken));
      return true;
    }
  );
});

test('immutability of returned config object', () => {
  const config = loadConfig({});
  assert.throws(() => {
    config.maxRepairAttempts = 10;
  }, /TypeError/);
});
