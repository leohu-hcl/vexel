import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, PowerOff, RotateCcw } from "lucide-react";
import { Button } from "@vexel/ui-kit";

interface Props {
  pluginId: string;
  slotName: string;
  onDisablePlugin?: (pluginId: string) => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Isolates any render crash inside a plugin-contributed view, viewer, or inspector panel
 * so a faulty plugin never whitescreens the Vexel Host Shell.
 */
export class PluginErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[Vexel Plugin Crash] plugin=${this.props.pluginId} slot=${this.props.slotName}`, error, info);
  }

  reset = () => {
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    return (
      <div className="m-3 rounded-[8px] border border-vx-danger/40 bg-vx-rail p-4 flex flex-col gap-3">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-vx-danger shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold text-vx-ink">
              插件面板异常已隔离 · 主工作台不受影响
            </div>
            <div className="vx-mono text-[11px] text-vx-ink-muted mt-0.5 truncate">
              {this.props.pluginId} @ {this.props.slotName}
            </div>
          </div>
        </div>

        <pre className="vx-mono text-[11px] text-[#fca5a5] bg-vx-ground border border-vx-line rounded-[6px] p-2.5 overflow-x-auto whitespace-pre-wrap break-words">
          {this.state.error.message || String(this.state.error)}
        </pre>

        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" icon={<RotateCcw className="w-3 h-3" />} onClick={this.reset}>
            重新渲染面板
          </Button>
          {this.props.onDisablePlugin && (
            <Button
              variant="danger"
              size="sm"
              icon={<PowerOff className="w-3 h-3" />}
              onClick={() => this.props.onDisablePlugin?.(this.props.pluginId)}
            >
              禁用此插件
            </Button>
          )}
        </div>
      </div>
    );
  }
}
