export function loadConfig(env = process.env) {
  const modeVal = env.DAWNPR_MODE;
  const mode = modeVal !== undefined && modeVal !== '' ? modeVal : 'fixture';
  if (mode !== 'fixture' && mode !== 'live') {
    throw new Error(`Invalid execution mode`);
  }

  function parsePositiveInt(val, defaultVal, name) {
    if (val === undefined || val === '') {
      return defaultVal;
    }
    if (typeof val !== 'string') {
      throw new Error(`Invalid ${name}`);
    }
    // Reject scientific notation, hex, floating point or non-digits including whitespace/signs
    if (!/^\d+$/.test(val)) {
      throw new Error(`Invalid ${name}`);
    }
    const num = Number(val);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Error(`Invalid ${name}`);
    }
    return num;
  }

  const maxRepairAttempts = parsePositiveInt(env.DAWNPR_MAX_REPAIR_ATTEMPTS, 2, 'DAWNPR_MAX_REPAIR_ATTEMPTS');
  const maxChangedFiles = parsePositiveInt(env.DAWNPR_MAX_CHANGED_FILES, 3, 'DAWNPR_MAX_CHANGED_FILES');
  const maxChangedLines = parsePositiveInt(env.DAWNPR_MAX_CHANGED_LINES, 100, 'DAWNPR_MAX_CHANGED_LINES');

  let sonarqubeHost;
  let sonarqubeToken;
  let githubToken;

  if (mode === 'live') {
    sonarqubeHost = env.SONARQUBE_HOST;
    sonarqubeToken = env.SONARQUBE_TOKEN;
    githubToken = env.GITHUB_TOKEN;

    if (!sonarqubeHost || typeof sonarqubeHost !== 'string' || sonarqubeHost.trim() === '') {
      throw new Error(`Missing or invalid SONARQUBE_HOST`);
    }
    if (!sonarqubeToken || typeof sonarqubeToken !== 'string' || sonarqubeToken.trim() === '') {
      throw new Error(`Missing or invalid SONARQUBE_TOKEN`);
    }
    if (!githubToken || typeof githubToken !== 'string' || githubToken.trim() === '') {
      throw new Error(`Missing or invalid GITHUB_TOKEN`);
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(sonarqubeHost);
    } catch {
      throw new Error(`Invalid SONARQUBE_HOST URL`);
    }

    if (parsedUrl.protocol !== 'https:') {
      throw new Error(`Invalid SONARQUBE_HOST URL protocol`);
    }

    if (parsedUrl.username || parsedUrl.password) {
      throw new Error(`Invalid SONARQUBE_HOST URL credentials`);
    }

    sonarqubeHost = parsedUrl.toString();
  } else {
    sonarqubeHost = undefined;
    sonarqubeToken = undefined;
    githubToken = undefined;
  }

  const config = {
    mode,
    maxRepairAttempts,
    maxChangedFiles,
    maxChangedLines,
    sonarqubeHost,
    sonarqubeToken,
    githubToken
  };

  return Object.freeze(config);
}
