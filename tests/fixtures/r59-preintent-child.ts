import { openExecutionAuthority } from '../../src/server/execution-authority-store.js';

const { dataRoot, runId, reservationId, jobId } = JSON.parse(process.argv[2]);
const store = openExecutionAuthority({ dataRoot });
store.prepareHostLock({ runId, reservationId, hostBinding: {
  jobId, hostLockId: 'synthetic-host-lock', runDir: '/tmp/r59-preintent-synthetic',
} });
process.send?.({ prepared: true, pid: process.pid });
process.once('disconnect', () => store.close());
