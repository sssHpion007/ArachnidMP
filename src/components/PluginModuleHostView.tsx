import React, { useEffect, useRef } from 'react';
import type { RegisteredPluginModuleView } from '../services/pluginManager';
import { externalPluginRuntime } from '../services/pluginManager';

interface PluginModuleHostViewProps {
  view: RegisteredPluginModuleView;
}

export const PluginModuleHostView: React.FC<PluginModuleHostViewProps> = ({ view }) => {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    try {
      const dispose = view.mount(container, view.api);
      return () => {
        try {
          if (typeof dispose === 'function') dispose();
        } catch (error) {
          externalPluginRuntime.reportModuleError(view.pluginId, error);
        }
      };
    } catch (error) {
      externalPluginRuntime.reportModuleError(view.pluginId, error);
      const message = error instanceof Error ? error.message : String(error);
      container.textContent = `Plugin view failed to start: ${message}`;
    }
  }, [view]);

  return <div className="flex min-h-0 flex-1 overflow-hidden" ref={containerRef} />;
};
