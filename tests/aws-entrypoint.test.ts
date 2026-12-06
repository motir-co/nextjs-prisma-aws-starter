import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  databaseUrl,
  EnvironmentError,
  RDS_CA_BUNDLE,
  resolveEnvironment,
} from '../scripts/aws/environment.mjs';

// THE IMAGE'S AWS ENTRYPOINT (MOTIR-9812): on AWS it turns the secret ARNs the
// stack hands the process into DATABASE_URL and the app's other variables; off
// AWS it adds nothing and runs the command as given. It accepts two contracts
// (MOTIR-12562): this repository's own CDK stack (infra/lib/app-stack.ts) and
// the release templates Motir's AWS adapter deploys the image with.

const DB_ARN = 'arn:aws:secretsmanager:region:account:secret:db';
const ENV_ARN = 'arn:aws:secretsmanager:region:account:secret:env';
const RELEASE_ENV_ARN = 'arn:aws:secretsmanager:region:account:secret:release-env';
const RDS_URL =
  'postgresql://app:s%40cret@app-db.abc123.eu-west-1.rds.amazonaws.com:5432/app?sslmode=require';
// Motir's connection secret (motir-core database/connectionSecret.ts): a
// generated `password` and the assembled `url` beside it.
const connectionSecret = { password: 's@cret', url: RDS_URL };
const rdsSecret = {
  username: 'app',
  password: 'p@ss/w:rd?',
  host: 'db.internal',
  port: 5432,
  engine: 'postgres',
};

function secrets(values: Record<string, unknown>) {
  const reads: string[] = [];
  const read = async (arn: string) => {
    reads.push(arn);
    if (!(arn in values)) throw new Error(`unexpected read of ${arn}`);
    return JSON.stringify(values[arn]);
  };
  return { read, reads };
}

describe('resolveEnvironment', () => {
  it('adds nothing and reads nothing when no ARN is set', async () => {
    const { read, reads } = secrets({});
    expect(await resolveEnvironment({ PORT: '3000' }, read)).toEqual({});
    expect(reads).toEqual([]);
  });

  it('builds DATABASE_URL from the RDS secret, with the RDS CA trusted', async () => {
    const { read } = secrets({ [DB_ARN]: rdsSecret });
    const added = await resolveEnvironment(
      { MOTIR_DATABASE_SECRET_ARN: DB_ARN, MOTIR_DATABASE_NAME: 'app' },
      read,
    );
    expect(added).toEqual({
      DATABASE_URL: 'postgresql://app:p%40ss%2Fw%3Ard%3F@db.internal:5432/app?sslmode=require',
      NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE,
    });
    expect(new URL(added['DATABASE_URL']!).password).toBe(encodeURIComponent(rdsSecret.password));
  });

  it('loads the environment secret, and an explicit variable wins over it', async () => {
    const { read } = secrets({
      [ENV_ARN]: { BETTER_AUTH_SECRET: 'from-secret', GOOGLE_CLIENT_ID: 'id', NOT_A_STRING: 1 },
    });
    const added = await resolveEnvironment(
      { MOTIR_ENV_SECRET_ARN: ENV_ARN, GOOGLE_CLIENT_ID: 'explicit' },
      read,
    );
    expect(added).toEqual({
      BETTER_AUTH_SECRET: 'from-secret',
      NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE,
    });
  });

  it('leaves an explicit DATABASE_URL alone, and still trusts the RDS CA', async () => {
    const { read, reads } = secrets({});
    const added = await resolveEnvironment(
      { MOTIR_DATABASE_SECRET_ARN: DB_ARN, DATABASE_URL: 'postgresql://x' },
      read,
    );
    // Still on AWS (an ARN is set), so the RDS CA is trusted all the same.
    expect(added).toEqual({ NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE });
    expect(reads).toEqual([]);
  });

  it('refuses a secret that is not a JSON object', async () => {
    await expect(
      resolveEnvironment({ MOTIR_ENV_SECRET_ARN: ENV_ARN }, async () => 'not json'),
    ).rejects.toThrow('The secret named by MOTIR_ENV_SECRET_ARN is not JSON');
  });

  it('reports a failed read by its variable and error class, never the SDK message', async () => {
    class AccessDeniedException extends Error {
      override name = 'AccessDeniedException';
    }
    const failure = resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: DB_ARN }, async () => {
      throw new AccessDeniedException(`denied; leaked ${rdsSecret.password}`);
    });
    await expect(failure).rejects.toThrow(EnvironmentError);
    await expect(failure).rejects.toThrow(
      'Reading the secret named by MOTIR_DATABASE_SECRET_ARN failed: AccessDeniedException',
    );
    await expect(failure).rejects.not.toThrow(rdsSecret.password);
  });

  it('refuses a secret with no string value', async () => {
    await expect(
      resolveEnvironment({ MOTIR_ENV_SECRET_ARN: ENV_ARN }, async () => undefined),
    ).rejects.toThrow('The secret named by MOTIR_ENV_SECRET_ARN has no string value');
  });
});

describe("resolveEnvironment — Motir's tenant release contract", () => {
  it('takes a connection secret’s url unchanged, with the RDS CA trusted', async () => {
    const { read } = secrets({ [DB_ARN]: connectionSecret });
    const added = await resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: DB_ARN }, read);
    expect(added).toEqual({ DATABASE_URL: RDS_URL, NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE });
  });

  it('prefers the url over the parts when a secret holds both', async () => {
    const { read } = secrets({ [DB_ARN]: { ...rdsSecret, dbname: 'app', url: RDS_URL } });
    const added = await resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: DB_ARN }, read);
    expect(added['DATABASE_URL']).toBe(RDS_URL);
  });

  it('falls back to the parts when the url is empty or not a string', async () => {
    for (const url of ['', 5432, null]) {
      const { read } = secrets({ [DB_ARN]: { ...rdsSecret, dbname: 'app', url } });
      const added = await resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: DB_ARN }, read);
      expect(added['DATABASE_URL']).toBe(
        'postgresql://app:p%40ss%2Fw%3Ard%3F@db.internal:5432/app?sslmode=require',
      );
    }
  });

  it('loads MOTIR_ENVIRONMENT_SECRET_ARN like MOTIR_ENV_SECRET_ARN', async () => {
    const { read } = secrets({
      [RELEASE_ENV_ARN]: { BETTER_AUTH_SECRET: 'from-release', EMAIL_PROVIDER: 'log', N: 1 },
    });
    const added = await resolveEnvironment(
      { MOTIR_ENVIRONMENT_SECRET_ARN: RELEASE_ENV_ARN, EMAIL_PROVIDER: 'explicit' },
      read,
    );
    expect(added).toEqual({
      BETTER_AUTH_SECRET: 'from-release',
      NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE,
    });
  });

  it('with both environment secrets, the explicit environment wins and the first read keeps its value', async () => {
    const { read, reads } = secrets({
      [ENV_ARN]: { BETTER_AUTH_SECRET: 'from-stack', A: 'stack' },
      [RELEASE_ENV_ARN]: { BETTER_AUTH_SECRET: 'from-release', B: 'release', C: 'release' },
    });
    const added = await resolveEnvironment(
      {
        MOTIR_ENV_SECRET_ARN: ENV_ARN,
        MOTIR_ENVIRONMENT_SECRET_ARN: RELEASE_ENV_ARN,
        C: 'explicit',
      },
      read,
    );
    expect(reads).toEqual([ENV_ARN, RELEASE_ENV_ARN]);
    expect(added).toEqual({
      BETTER_AUTH_SECRET: 'from-stack',
      A: 'stack',
      B: 'release',
      NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE,
    });
  });

  it('trusts the RDS CA when DATABASE_URL is already an RDS host (the container shape)', async () => {
    const { read, reads } = secrets({});
    for (const host of [
      'db.abc.us-east-1.rds.amazonaws.com',
      'db.abc.cn-north-1.rds.amazonaws.com.cn',
    ]) {
      const added = await resolveEnvironment(
        { DATABASE_URL: `postgresql://app:pw@${host}:5432/app?sslmode=require` },
        read,
      );
      expect(added).toEqual({ NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE });
    }
    expect(reads).toEqual([]);
  });

  it('leaves NODE_EXTRA_CA_CERTS alone when it is set, and adds it nowhere off AWS', async () => {
    const { read } = secrets({ [DB_ARN]: connectionSecret });
    expect(
      await resolveEnvironment(
        { MOTIR_DATABASE_SECRET_ARN: DB_ARN, NODE_EXTRA_CA_CERTS: '/etc/own.pem' },
        read,
      ),
    ).toEqual({ DATABASE_URL: RDS_URL });
    expect(
      await resolveEnvironment({ DATABASE_URL: 'postgresql://app:pw@localhost:5432/app' }, read),
    ).toEqual({});
    expect(
      await resolveEnvironment(
        { DATABASE_URL: 'postgresql://app:pw@rds.amazonaws.com.evil.example/app' },
        read,
      ),
    ).toEqual({});
    expect(await resolveEnvironment({ DATABASE_URL: 'not a url' }, read)).toEqual({});
  });

  it('never puts a secret value into an error from the release contract', async () => {
    const leaked = 'release-secret-value';
    class ResourceNotFoundException extends Error {
      override name = 'ResourceNotFoundException';
    }
    const failedRead = resolveEnvironment(
      { MOTIR_ENVIRONMENT_SECRET_ARN: RELEASE_ENV_ARN },
      async () => {
        throw new ResourceNotFoundException(`missing; ${leaked}`);
      },
    );
    await expect(failedRead).rejects.toThrow(
      'Reading the secret named by MOTIR_ENVIRONMENT_SECRET_ARN failed: ResourceNotFoundException',
    );
    await expect(failedRead).rejects.not.toThrow(leaked);

    await expect(
      resolveEnvironment({ MOTIR_ENVIRONMENT_SECRET_ARN: RELEASE_ENV_ARN }, async () => leaked),
    ).rejects.toThrow(/^The secret named by MOTIR_ENVIRONMENT_SECRET_ARN is not JSON$/);

    const { read } = secrets({ [DB_ARN]: { password: leaked, url: 42 } });
    const noUrl = resolveEnvironment({ MOTIR_DATABASE_SECRET_ARN: DB_ARN }, read);
    await expect(noUrl).rejects.toThrow('The database secret has no username, host, port, dbname');
    await expect(noUrl).rejects.not.toThrow(leaked);
  });
});

// THE CONTRACT EACH MOTIR RELEASE TEMPLATE HANDS THE IMAGE, held here so the two
// cannot drift apart again (MOTIR-12562). Source: motir-core
// packages/orchestrator/aws-tenant-stacks/function-release.yaml (the function's
// `Variables`) and container-release.yaml (`Environment` + `Secrets`). When a
// template changes what it sets, change the fixture with it.
describe('Motir release templates → resolveEnvironment', () => {
  const releaseSecrets = {
    [DB_ARN]: connectionSecret,
    [RELEASE_ENV_ARN]: { BETTER_AUTH_SECRET: 'generated', GOOGLE_CLIENT_SECRET: 'g' },
  };

  it('function shape: the database and every release secret reach the app', async () => {
    const { read } = secrets(releaseSecrets);
    const functionEnvironment = {
      AWS_LWA_PORT: '3000',
      AWS_LWA_READINESS_CHECK_PATH: '/api/health',
      MOTIR_ENVIRONMENT: 'production',
      MOTIR_ENVIRONMENT_SECRET_ARN: RELEASE_ENV_ARN,
      MOTIR_DATABASE_SECRET_ARN: DB_ARN,
      MOTIR_ENVIRONMENT_SECRET_VERSION: 'config-hash',
      BETTER_AUTH_URL: 'https://app.example',
    };
    expect(await resolveEnvironment(functionEnvironment, read)).toEqual({
      DATABASE_URL: RDS_URL,
      BETTER_AUTH_SECRET: 'generated',
      GOOGLE_CLIENT_SECRET: 'g',
      NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE,
    });
  });

  it('function shape with no database: an empty database ARN reads nothing', async () => {
    const { read, reads } = secrets(releaseSecrets);
    const added = await resolveEnvironment(
      { MOTIR_ENVIRONMENT_SECRET_ARN: RELEASE_ENV_ARN, MOTIR_DATABASE_SECRET_ARN: '' },
      read,
    );
    expect(reads).toEqual([RELEASE_ENV_ARN]);
    expect(added['DATABASE_URL']).toBeUndefined();
  });

  it('container shape: values arrive set, and only the RDS CA is added', async () => {
    const { read, reads } = secrets({});
    const containerEnvironment = {
      PORT: '3000',
      MOTIR_ENVIRONMENT: 'production',
      DATABASE_URL: RDS_URL, // `${DatabaseSecretArn}:url::`
      BETTER_AUTH_SECRET: 'generated', // a `# <release secrets>` entry
    };
    expect(await resolveEnvironment(containerEnvironment, read)).toEqual({
      NODE_EXTRA_CA_CERTS: RDS_CA_BUNDLE,
    });
    expect(reads).toEqual([]);
  });
});

describe('databaseUrl', () => {
  it('prefers the secret’s dbname over the fallback', () => {
    expect(databaseUrl({ ...rdsSecret, password: 'pw', dbname: 'main' }, 'app')).toBe(
      'postgresql://app:pw@db.internal:5432/main?sslmode=require',
    );
  });

  it('names every field it is missing', () => {
    expect(() => databaseUrl({ username: 'app' }, undefined)).toThrow(
      'The database secret has no password, host, port, dbname',
    );
  });
});

describe('entrypoint.mjs', () => {
  const entrypoint = join(__dirname, '..', 'scripts', 'aws', 'entrypoint.mjs');
  const env = { NODE_ENV: 'test', PATH: process.env['PATH'] } as const;

  it('off AWS, runs the command as given and exits with its status', () => {
    const run = spawnSync(
      process.execPath,
      [
        entrypoint,
        process.execPath,
        '-e',
        'console.log(process.env.DATABASE_URL ?? "unset"); process.exit(3)',
      ],
      { env, encoding: 'utf8' },
    );
    expect(run.stdout.trim()).toBe('unset');
    expect(run.status).toBe(3);
  });

  it('starts the command trusting the RDS CA when DATABASE_URL is an RDS host', () => {
    const run = spawnSync(
      process.execPath,
      [entrypoint, process.execPath, '-e', 'console.log(process.env.NODE_EXTRA_CA_CERTS)'],
      { env: { ...env, DATABASE_URL: RDS_URL }, encoding: 'utf8' },
    );
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe(RDS_CA_BUNDLE);
    expect(run.stderr).not.toContain('s%40cret');
  });

  it('refuses to start with no command', () => {
    const run = spawnSync(process.execPath, [entrypoint], { env, encoding: 'utf8' });
    expect(run.status).toBe(64);
    expect(run.stderr).toContain('no command to run');
  });
});
