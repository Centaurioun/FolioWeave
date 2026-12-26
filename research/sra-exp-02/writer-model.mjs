import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

const STATE_FILE = 'state.json';
const LOCK_FILE = 'state.writer-lock';

const digest = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sortedResources = (resources) => Object.fromEntries(Object.entries(resources).sort(([left], [right]) => compareText(left, right)));
const indexFor = (resources) => Object.keys(resources).sort(compareText);

export class RevisionConflictError extends Error {
  constructor() {
    super('REVISION_CONFLICT');
    this.name = 'RevisionConflictError';
  }
}

export class WriterBusyError extends Error {
  constructor() {
    super('WRITER_BUSY');
    this.name = 'WriterBusyError';
  }
}

export class PublicationOutcomeUncertainError extends Error {
  constructor(operationId, options) {
    super(`PUBLICATION_OUTCOME_UNCERTAIN:${operationId}`, options);
    this.name = 'PublicationOutcomeUncertainError';
    this.operationId = operationId;
  }
}

export class SyntheticWriterStore {
  constructor(root, { maxManifestBytes = 64 * 1024 * 1024 } = {}) {
    this.root = path.resolve(root);
    this.statePath = path.join(this.root, STATE_FILE);
    this.lockPath = path.join(this.root, LOCK_FILE);
    if (!Number.isSafeInteger(maxManifestBytes) || maxManifestBytes <= 0) {
      throw new Error('INVALID_MANIFEST_LIMIT');
    }
    this.maxManifestBytes = maxManifestBytes;
  }

  async initialize(resources = {}) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = await this.acquireLock();
    try {
      try {
        await this.read();
        return;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      const normalized = sortedResources(resources);
      const revision = {
        incarnationId: randomUUID(),
        generation: 0,
        resourceDigest: digest(normalized),
      };
      const index = indexFor(normalized);
      await this.publish({
        schemaVersion: 1,
        resources: normalized,
        index,
        indexDigest: digest(index),
        revision,
        lastOperationId: 'initialize',
        operationReceipts: [{ operationId: 'initialize', generation: 0, resourceDigest: revision.resourceDigest }],
      });
    } finally {
      await lock.close();
      await rm(this.lockPath, { force: true });
    }
  }

  async read() {
    const bytes = await readFile(this.statePath);
    if (bytes.byteLength > this.maxManifestBytes) throw new Error('MANIFEST_SIZE_LIMIT');
    const state = JSON.parse(bytes.toString('utf8'));
    if (state?.schemaVersion !== 1 || typeof state.resources !== 'object' || state.resources === null ||
        typeof state.revision?.incarnationId !== 'string' || !Number.isSafeInteger(state.revision?.generation) ||
        state.revision.generation < 0 || state.revision.resourceDigest !== digest(sortedResources(state.resources)) ||
        !Array.isArray(state.operationReceipts) || state.operationReceipts.some((receipt) =>
          typeof receipt?.operationId !== 'string' || !Number.isSafeInteger(receipt.generation) ||
          receipt.generation < 0 || receipt.generation > state.revision.generation ||
          typeof receipt.resourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.resourceDigest))) {
      throw new Error('RESOURCE_REVISION_INTEGRITY_MISMATCH');
    }
    const expectedIndex = indexFor(state.resources);
    const indexConsistent = JSON.stringify(state.index) === JSON.stringify(expectedIndex) &&
      state.indexDigest === digest(expectedIndex);
    return { ...state, indexConsistent };
  }

  async commit({ expectedGeneration, expectedIncarnationId, resources, operationId = randomUUID(), failAt }) {
    this.validateOperationId(operationId);
    const lock = await this.acquireLock();
    try {
      const current = await this.read();
      if (current.revision.generation !== expectedGeneration ||
          current.revision.incarnationId !== expectedIncarnationId) throw new RevisionConflictError();
      if (!current.indexConsistent) throw new Error('DERIVED_INDEX_REPAIR_REQUIRED');
      if (current.operationReceipts.some((receipt) => receipt.operationId === operationId)) {
        throw new Error('OPERATION_ID_REUSED');
      }
      const normalized = sortedResources(resources);
      const revision = {
        incarnationId: current.revision.incarnationId,
        generation: current.revision.generation + 1,
        resourceDigest: digest(normalized),
      };
      const index = indexFor(normalized);
      await this.publish({
        schemaVersion: 1,
        resources: normalized,
        index,
        indexDigest: digest(index),
        revision,
        lastOperationId: operationId,
        operationReceipts: [...current.operationReceipts, {
          operationId,
          generation: revision.generation,
          resourceDigest: revision.resourceDigest,
        }],
      }, failAt);
      return { status: 'COMMITTED', revision, operationId };
    } finally {
      await lock.close();
      await rm(this.lockPath, { force: true });
    }
  }

  async restore({ expectedGeneration, expectedIncarnationId, snapshotResources, operationId = randomUUID() }) {
    this.validateOperationId(operationId);
    const lock = await this.acquireLock();
    try {
      const current = await this.read();
      if (current.revision.generation !== expectedGeneration ||
          current.revision.incarnationId !== expectedIncarnationId) throw new RevisionConflictError();
      if (current.operationReceipts.some((receipt) => receipt.operationId === operationId)) {
        throw new Error('OPERATION_ID_REUSED');
      }
      const normalized = sortedResources(snapshotResources);
      const revision = {
        incarnationId: randomUUID(),
        generation: current.revision.generation + 1,
        resourceDigest: digest(normalized),
      };
      const index = indexFor(normalized);
      await this.publish({
        schemaVersion: 1,
        resources: normalized,
        index,
        indexDigest: digest(index),
        revision,
        lastOperationId: operationId,
        operationReceipts: [...current.operationReceipts, {
          operationId,
          generation: revision.generation,
          resourceDigest: revision.resourceDigest,
        }],
      });
      return { status: 'RESTORED', revision, operationId };
    } finally {
      await lock.close();
      await rm(this.lockPath, { force: true });
    }
  }

  async repairDerivedIndex(expectedGeneration, expectedIncarnationId, { failAt } = {}) {
    const lock = await this.acquireLock();
    try {
      const current = await this.read();
      if (current.revision.generation !== expectedGeneration ||
          current.revision.incarnationId !== expectedIncarnationId) throw new RevisionConflictError();
      if (current.indexConsistent) return { status: 'ALREADY_CONSISTENT', revision: current.revision };
      const index = indexFor(current.resources);
      const operationId = `repair-index:${randomUUID()}`;
      await this.publish({
        schemaVersion: 1,
        resources: current.resources,
        index,
        indexDigest: digest(index),
        revision: current.revision,
        lastOperationId: operationId,
        operationReceipts: [...current.operationReceipts, {
          operationId,
          generation: current.revision.generation,
          resourceDigest: current.revision.resourceDigest,
        }],
      }, failAt);
      return { status: 'INDEX_REBUILT', revision: current.revision };
    } finally {
      await lock.close();
      await rm(this.lockPath, { force: true });
    }
  }

  async reconcile(operationId) {
    this.validateOperationId(operationId);
    const lock = await this.acquireLock();
    try {
      const state = await this.read();
      const receipt = state.operationReceipts.find((candidate) => candidate.operationId === operationId);
      if (!receipt) return { status: 'NOT_PUBLISHED', observedGeneration: state.revision.generation };
      await this.syncDirectory();
      return {
        status: receipt.generation === state.revision.generation
          ? 'COMMITTED_AFTER_RECONCILIATION'
          : 'COMMITTED_THEN_SUPERSEDED',
        operationGeneration: receipt.generation,
        operationResourceDigest: receipt.resourceDigest,
        observedGeneration: state.revision.generation,
        incarnationId: state.revision.incarnationId,
        resourceDigest: state.revision.resourceDigest,
      };
    } finally {
      await lock.close();
      await rm(this.lockPath, { force: true });
    }
  }

  cursorFor(state) {
    return {
      incarnationId: state.revision.incarnationId,
      generation: state.revision.generation,
      resourceDigest: state.revision.resourceDigest,
    };
  }

  cursorIsCurrent(cursor, state) {
    return cursor.incarnationId === state.revision.incarnationId &&
      cursor.generation === state.revision.generation &&
      cursor.resourceDigest === state.revision.resourceDigest;
  }

  async acquireLock() {
    let handle;
    try {
      handle = await open(this.lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      await handle.sync();
      return handle;
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => undefined);
        await rm(this.lockPath, { force: true }).catch(() => undefined);
      }
      if (error?.code === 'EEXIST') throw new WriterBusyError();
      throw error;
    }
  }

  validateOperationId(operationId) {
    if (typeof operationId !== 'string' || operationId.trim().length === 0) {
      throw new Error('INVALID_OPERATION_ID');
    }
  }

  async publish(state, failAt) {
    const temporaryPath = path.join(this.root, `.state-${randomUUID()}.tmp`);
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxManifestBytes) throw new Error('MANIFEST_SIZE_LIMIT');
    let renamed = false;
    let handleClosed = false;
    const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
      if (failAt === 'before-rename') throw new Error('INJECTED_BEFORE_RENAME');
      await handle.close();
      handleClosed = true;
      await rename(temporaryPath, this.statePath);
      renamed = true;
      if (failAt === 'after-rename-before-directory-sync') {
        throw new PublicationOutcomeUncertainError(state.lastOperationId);
      }
      await this.syncDirectory();
    } catch (error) {
      if (!handleClosed) await handle.close().catch(() => undefined);
      if (!renamed) await rm(temporaryPath, { force: true }).catch(() => undefined);
      if (renamed && !(error instanceof PublicationOutcomeUncertainError)) {
        throw new PublicationOutcomeUncertainError(state.lastOperationId, { cause: error });
      }
      throw error;
    }
  }

  async syncDirectory() {
    const handle = await open(this.root, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
