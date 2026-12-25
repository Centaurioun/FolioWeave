import { createMacOSHostInventorySource, inspectLocalInDesignHost } from '@folioweave/native-bridge';

// Opt-in, read-only bundle inventory. It does not query or launch InDesign.
const report = await inspectLocalInDesignHost(createMacOSHostInventorySource());
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
