import { openExecutionAuthority } from '../../src/server/execution-authority-store.js';

const input = JSON.parse(process.argv[2]) as {
  dataRoot: string;
  action: 'reserve' | 'retire' | 'beginDispatch';
  args: Record<string, string>;
};
const store = openExecutionAuthority({ dataRoot: input.dataRoot });
process.send?.({ type: 'ready' });
process.once('message', () => {
  try {
    if (input.action === 'beginDispatch') store.prepareHostLock({ runId: input.args.runId!, reservationId: input.args.reservationId!, hostBinding: { jobId: input.args.jobId!, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } });
    const result = input.action === 'reserve'
      ? store.reserve(input.args as Parameters<typeof store.reserve>[0])
      : input.action === 'retire'
        ? store.retire(input.args as Parameters<typeof store.retire>[0])
        : store.beginDispatch({ runId: input.args.runId!, reservationId: input.args.reservationId!,
            hostBinding: { jobId: input.args.jobId!, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } });
    process.send?.({ type: 'result', ok: true, result });
  } catch (error) {
    process.send?.({ type: 'result', ok: false, error: String(error) });
  } finally {
    // Keep the process alive at the durable receipt barrier for crash tests.
    process.once('disconnect', () => store.close());
  }
});
