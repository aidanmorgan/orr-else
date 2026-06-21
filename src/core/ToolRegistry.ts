import { signalingPlugin } from '../plugins/signaling.js';
import { teammatePlugin, TeammateFactory } from '../plugins/teammates.js';
import type { RuntimePlugin } from './RuntimeServices.js';
import type { ConfigLoader } from './ConfigLoader.js';
import type { EventStore } from './EventStore.js';
import type { Observability } from './Observability.js';

/**
 * Narrow dependency surface for ToolRegistry.
 * Replaces the broad RuntimeServices bag.
 */
export interface GateReadinessDeps {
  observability: Observability;
  configLoader: ConfigLoader;
  eventStore: EventStore;
  plugins: {
    bd: RuntimePlugin;
    git: RuntimePlugin;
    mailbox: RuntimePlugin;
    meta: RuntimePlugin;
    quality: RuntimePlugin;
  };
}

export interface HarnessTool {
  name: string;
  description: string;
  parameters: any;
  execute: (args: any, context?: any) => Promise<any>;
}

export class ToolRegistry {
  constructor(private readonly services: GateReadinessDeps) {}

  public getOrchestratorTools(): HarnessTool[] {
    const factory = new TeammateFactory(
      this.services.observability,
      this.services.configLoader,
      this.services.eventStore
    );
    return [
      ...this.services.plugins.bd.tools,
      ...this.services.plugins.git.tools,
      ...teammatePlugin(factory).tools,
      ...this.services.plugins.mailbox.tools,
      ...this.services.plugins.meta.tools
    ] as any;
  }

  public getStateTools(): HarnessTool[] {
    return [
      ...this.services.plugins.mailbox.tools,
      ...this.services.plugins.quality.tools,
      ...signalingPlugin.tools
    ] as any;
  }

  public getAllTools(): HarnessTool[] {
    return [
      ...this.getOrchestratorTools(),
      ...this.getStateTools()
    ];
  }
}
