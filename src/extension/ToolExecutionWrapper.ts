import type { ConfigLoader } from '../core/ConfigLoader.js';
import type { EventStore } from '../core/EventStore.js';

/**
 * Narrow dependency surface for ToolExecutionWrapper.
 * Replaces the broad RuntimeServices bag for tool-wrapping consumers.
 */
export interface ToolWrapperDeps {
  configLoader: ConfigLoader;
  eventStore: EventStore;
}
