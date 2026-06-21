import type { ConfigLoader } from '../core/ConfigLoader.js';
import type { EventStore } from '../core/EventStore.js';

/**
 * Narrow port for posting worker signals (e.g. postWorkerSignal).
 * The full RuntimeServices satisfies this interface at the composition root.
 */
export interface SignalPostPort {
  postWorkerSignal(path: string, method: string, body?: unknown): Promise<unknown>;
}

/**
 * Narrow dependency surface for ToolExecutionWrapper.
 * Replaces the broad RuntimeServices bag for tool-wrapping consumers.
 */
export interface ToolWrapperDeps {
  configLoader: ConfigLoader;
  eventStore: EventStore;
}
