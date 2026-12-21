import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { DbAdapter } from '../src/core/db';
import { Store } from '../src/core/store';
import { BlobStore } from '../src/core/blobs';
import { migrate } from '../src/core/migrate';
import { warmObservationCache } from '../src/core/observation';
import { createHttpServer } from '../src/transport/http';
import { Logger } from '../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../src/runtime/config';
import type { EventEnvelope } from '../src/contracts/events';

export const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

export function tempRoot(prefix = 'umcm-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeRoot(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

export type Core = {
  root: string;
  db: DbAdapter;
  store: Store;
  blobs: BlobStore;
  pragmas: Record<string, string | number>;
  sqlSha256: string;
  close: () => void;
};

export function openCore(root: string): Core {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const db = new DbAdapter(paths.dbFile);
  const pragmas = db.applyPragmas();
  const migration = migrate(db, MIGRATIONS_DIR);
  warmObservationCache(db);
  const store = new Store(db);
  store.ensureCoreSource();
  const blobs = new BlobStore(db, store, paths.blobsDir);
  blobs.ensureDirs();
  return { root, db, store, blobs, pragmas, sqlSha256: migration.sqlSha256, close: () => db.close() };
}

export type TestServer = {
  base: string;
  secrets: { adapterToken: string; ownerToken: string };
  core: Core;
  stop: () => Promise<void>;
};

export async function startTestServer(root: string): Promise<TestServer> {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const core = openCore(root);
  const logger = new Logger(paths.logsDir);
  const server = createHttpServer({
    db: core.db,
    store: core.store,
    blobs: core.blobs,
    logger,
    runtime: {
      instanceId: randomUUID(),
      pid: process.pid,
      startedAtMs: Date.now(),
      nodeVersion: process.version,
      sqliteVersion: core.db.sqliteVersion,
      platform: process.platform,
      arch: process.arch,
      dataRoot: root,
      port: 0,
    },
    secrets,
    pragmas: core.pragmas,
    sqlSha256: core.sqlSha256,
    onStop: () => {
      server.close();
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    secrets,
    core,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close();
    },
  };
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export type EnvelopeInput = Partial<EventEnvelope> & {
  eventKey: string;
  raw?: Buffer | string;
  text?: string | null;
};

export function envelope(sourceId: string, conversationId: string, input: EnvelopeInput): EventEnvelope {
  const raw = input.raw === undefined ? Buffer.from(input.text ?? '', 'utf8') : typeof input.raw === 'string' ? Buffer.from(input.raw, 'utf8') : input.raw;
  return {
    v: 1,
    sourceId,
    conversationId,
    eventKey: input.eventKey,
    nativeSeq: input.nativeSeq,
    turnKey: input.turnKey,
    occurredAtMs: input.occurredAtMs,
    supersedesEventKey: input.supersedesEventKey,
    kind: input.kind ?? 'user_message',
    actor: input.actor ?? 'human',
    phase: input.phase ?? 'visible',
    text: input.text === undefined ? null : input.text,
    rawEncoding: input.rawEncoding ?? 'source_bytes',
    rawBase64: raw.toString('base64'),
    rawSha256: sha256Hex(raw),
    nativeType: input.nativeType ?? 'test',
    attachments: input.attachments,
  };
}

export function batch(
  sourceId: string,
  conversationId: string,
  events: EventEnvelope[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { v: 1, sourceId, conversationId, batchId: randomUUID(), mode: 'live', events, ...extra };
}

export async function call(
  base: string,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

export async function registerTestSource(base: string, token: string, sourceId = 'src-test'): Promise<void> {
  const r = await call(base, token, 'POST', '/v1/sources/register', {
    sourceId,
    host: 'test-host',
    profile: 'test-profile',
    version: '1.0.0',
    capabilities: { liveEvents: 'verified' },
  });
  if (r.status !== 200) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
}
