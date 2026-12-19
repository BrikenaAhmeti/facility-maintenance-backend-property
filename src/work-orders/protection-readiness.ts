import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { Database } from '../database/database';
import { WorkOrderProtections } from './work-order-protections';

async function run() {
  const [action] = process.argv.slice(2);
  if (action !== 'begin' && action !== 'complete') {
    throw new Error('Use begin or complete for the work order protection rebuild');
  }
  if (existsSync('.env')) loadEnvFile();

  const database = new Database();
  try {
    await new WorkOrderProtections(database).setRebuildComplete(action === 'complete');
    console.log(
      action === 'complete'
        ? 'Work order protection rebuild marked complete'
        : 'Node archiving blocked while work order protection is rebuilt',
    );
  } finally {
    await database.onModuleDestroy();
  }
}

if (require.main === module) {
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
