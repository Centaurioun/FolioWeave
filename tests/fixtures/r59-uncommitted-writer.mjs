import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const [root, runId] = process.argv.slice(2);
const db = new DatabaseSync(join(root, 'execution-authority-v1.sqlite'));
db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
db.prepare("UPDATE runs SET state='dispatching' WHERE run_id=?").run(runId);
db.prepare("INSERT INTO audit(at,event,run_id,detail) VALUES(?,?,?,?)")
  .run(Date.now(), 'synthetic-uncommitted', runId, '{}');
// The parent kills this process only after both writes have completed.
process.send?.('uncommitted');
process.on('message', () => {});
