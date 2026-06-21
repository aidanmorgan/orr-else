import type { ConfigLoader } from '../core/ConfigLoader.js';
import type { EventStore } from '../core/EventStore.js';
import type { Observability } from '../core/Observability.js';

/**
 * Narrow dependency surface for Pi observer registration functions
 * (registerPiToolObservers, registerAgentLifecycleObservers, handleAgentLifecycleFailure).
 * Replaces the broad RuntimeServices bag for Pi-event-observer consumers.
 */
export interface PiObserverDeps {
  eventStore: EventStore;
  configLoader: ConfigLoader;
  observability: Observability;
}

