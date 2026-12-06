// What the AWS entrypoint adds to the app's environment (MOTIR-9812), kept
// apart from entrypoint.mjs so tests/aws-entrypoint.test.ts can drive it with
// no AWS call.
//
// On AWS the process is handed ARNs, not values, under one of two contracts
// (MOTIR-12562), and both are accepted:
//
//   THIS REPOSITORY'S CDK STACK (infra/lib/app-stack.ts)
//   MOTIR_DATABASE_SECRET_ARN     the RDS-generated secret ({ username, password,
//                                 host, port, dbname? }); MOTIR_DATABASE_NAME
//                                 names the database when the secret does not
//   MOTIR_ENV_SECRET_ARN          a JSON object of further variables
//                                 (BETTER_AUTH_SECRET, GOOGLE_*, …)
//
//   MOTIR'S TENANT RELEASE — function shape (function-release.yaml)
//   MOTIR_DATABASE_SECRET_ARN     Motir's connection secret ({ password, url });
//                                 its `url` is taken as DATABASE_URL, unchanged
//   MOTIR_ENVIRONMENT_SECRET_ARN  a JSON object of the release's variables
//
//   MOTIR'S TENANT RELEASE — container shape (container-release.yaml)
//   DATABASE_URL and every secret variable arrive already set (ECS `secrets`);
//   only the RDS CA needs adding.
//
// A variable already set in the environment always wins, so a value passed
// explicitly is never replaced by a secret's; between the two environment
// secrets the first one read (MOTIR_ENV_SECRET_ARN) keeps a name. With no ARN
// set and no RDS database — on Fly, on the serverless target, on a laptop —
// nothing is added.

/**
 * A failure the entrypoint may print. Its message is built only from fixed text
 * and variable NAMES, never from a value the environment or a secret holds, so
 * printing it cannot leak a credential.
 */
export class EnvironmentError extends Error {
  name = 'EnvironmentError';
}

/** The RDS certificate bundle the image ships; see the Dockerfile. */
export const RDS_CA_BUNDLE = '/app/aws/rds-global-bundle.pem';

/** The variables naming a JSON object of further variables, in the order they
 *  are read: this repository's stack's, then Motir's release's. */
const ENVIRONMENT_SECRET_VARIABLES = ['MOTIR_ENV_SECRET_ARN', 'MOTIR_ENVIRONMENT_SECRET_ARN'];

/** Every variable whose presence means the image runs on AWS. */
const AWS_SECRET_VARIABLES = [...ENVIRONMENT_SECRET_VARIABLES, 'MOTIR_DATABASE_SECRET_ARN'];

/** Amazon RDS endpoints, in the commercial partitions and in China. */
const RDS_HOST = /\.rds\.amazonaws\.com(\.cn)?$/;

/**
 * @param {Record<string, string | undefined>} env
 * @param {(arn: string) => Promise<string | undefined>} readSecret
 * @returns {Promise<Record<string, string>>}
 */
export async function resolveEnvironment(env, readSecret) {
  /** @type {Record<string, string>} */
  const added = {};

  for (const source of ENVIRONMENT_SECRET_VARIABLES) {
    const arn = env[source];
    if (!arn) continue;
    const values = parseObject(await readNamedSecret(readSecret, arn, source), source);
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === 'string' && env[name] === undefined && !(name in added)) {
        added[name] = value;
      }
    }
  }

  const databaseSecretArn = env['MOTIR_DATABASE_SECRET_ARN'];
  if (databaseSecretArn && env['DATABASE_URL'] === undefined) {
    const secret = parseObject(
      await readNamedSecret(readSecret, databaseSecretArn, 'MOTIR_DATABASE_SECRET_ARN'),
      'MOTIR_DATABASE_SECRET_ARN',
    );
    added['DATABASE_URL'] = secretDatabaseUrl(secret, env['MOTIR_DATABASE_NAME']);
  }

  // RDS requires TLS, and `sslmode=require` verifies the server's certificate
  // (pg-connection-string 2.x reads it as verify-full), which is signed by
  // Amazon RDS's own CA rather than a public one. So on AWS the shipped bundle
  // is trusted whoever built the URL.
  if (env['NODE_EXTRA_CA_CERTS'] === undefined && runsOnAws(env, added)) {
    added['NODE_EXTRA_CA_CERTS'] = RDS_CA_BUNDLE;
  }

  return added;
}

/**
 * DATABASE_URL from a database secret: Motir's connection secret carries the
 * assembled `url`, taken unchanged; an RDS-generated secret carries the parts.
 *
 * @param {Record<string, unknown>} secret
 * @param {string | undefined} fallbackName
 */
function secretDatabaseUrl(secret, fallbackName) {
  const url = secret['url'];
  if (typeof url === 'string' && url !== '') return url;
  return databaseUrl(secret, fallbackName);
}

/**
 * Whether the process runs on AWS: a secret ARN was handed to it, or its
 * database is an Amazon RDS endpoint (Motir's container shape, which sets
 * DATABASE_URL directly and hands no ARN).
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} added
 */
function runsOnAws(env, added) {
  if (AWS_SECRET_VARIABLES.some((name) => Boolean(env[name]))) return true;
  return isRdsUrl(env['DATABASE_URL'] ?? added['DATABASE_URL']);
}

/**
 * @param {string | undefined} url
 */
function isRdsUrl(url) {
  if (!url) return false;
  try {
    return RDS_HOST.test(new URL(url).hostname);
  } catch {
    // Not a URL: Prisma will refuse it with its own error; it is not ours to judge.
    return false;
  }
}

/**
 * The Postgres URL for an RDS-generated secret. Every part is percent-encoded,
 * so a generated password with `@`, `/` or `:` in it cannot break the URL.
 *
 * @param {Record<string, unknown>} secret
 * @param {string | undefined} fallbackName
 */
export function databaseUrl(secret, fallbackName) {
  const field = (/** @type {string} */ name) => {
    const value = secret[name];
    if (typeof value === 'string' && value !== '') return value;
    if (typeof value === 'number') return String(value);
    return undefined;
  };
  const name = field('dbname') ?? fallbackName;
  const parts = {
    username: field('username'),
    password: field('password'),
    host: field('host'),
    port: field('port'),
    dbname: name,
  };
  const missing = Object.entries(parts)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new EnvironmentError(`The database secret has no ${missing.join(', ')}`);
  }
  const enc = encodeURIComponent;
  return `postgresql://${enc(parts.username)}:${enc(parts.password)}@${parts.host}:${parts.port}/${enc(parts.dbname)}?sslmode=require`;
}

/**
 * Reads one secret. A failure is reported by the variable that named it and the
 * error's class (`AccessDeniedException`, `ResourceNotFoundException`, …); the
 * SDK's own message is dropped, since nothing promises it holds no value.
 *
 * @param {(arn: string) => Promise<string | undefined>} readSecret
 * @param {string} arn
 * @param {string} source
 */
async function readNamedSecret(readSecret, arn, source) {
  let text;
  try {
    text = await readSecret(arn);
  } catch (error) {
    const kind = error instanceof Error ? error.name : typeof error;
    throw new EnvironmentError(`Reading the secret named by ${source} failed: ${kind}`);
  }
  if (typeof text !== 'string') {
    throw new EnvironmentError(`The secret named by ${source} has no string value`);
  }
  return text;
}

/**
 * @param {string} text
 * @param {string} source
 * @returns {Record<string, unknown>}
 */
function parseObject(text, source) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new EnvironmentError(`The secret named by ${source} is not JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EnvironmentError(`The secret named by ${source} is not a JSON object`);
  }
  return value;
}
