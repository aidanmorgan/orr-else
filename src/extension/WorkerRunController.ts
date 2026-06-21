import type { ConfigLoader } from '../core/ConfigLoader.js';
import type { EventStore } from '../core/EventStore.js';
import type { ToolCallPathFactory } from '../core/ToolCallPathFactory.js';
import type { RuntimeServices } from '../core/RuntimeServices.js';

/**
 * Narrow dependency surface for WorkerRunController functions
 * (initializeWorkerRun, runParentSequenceActionsBeforeActive).
 * Replaces the broad RuntimeServices bag for worker-run consumers.
 *
 * RuntimeServices['plugins'] is a narrow projection and acceptable here.
 */
export interface WorkerRunDeps {
  configLoader: ConfigLoader;
  eventStore: EventStore;
  toolCallPathFactory: ToolCallPathFactory;
  plugins: RuntimeServices['plugins'];
}
