import { HitchTerminalPane, type TerminalCanvasContextMenuEvent } from "@hitch/ui-terminal";
import type { HitchRpcClient, PtySessionSummary, UiSurfacePreferences } from "@hitch/protocol";

type Props = {
  client: HitchRpcClient;
  session: PtySessionSummary;
  prefs: UiSurfacePreferences;
  dark: boolean;
  onError: (message: string) => void;
  onOpenFilePath: (path: string) => void;
  onRestart: () => void;
  onClose: () => void;
  onCanvasContextMenu?: (event: TerminalCanvasContextMenuEvent) => void;
};

export default function TerminalSession({ client, session, prefs, dark, onError, ...actions }: Props) {
  const params = { pty_id: session.pty_id, target_node_id: session.origin_node_id };
  return <HitchTerminalPane {...actions} dark={dark} cols={session.cols} rows={session.rows}
    exitCode={session.running ? undefined : session.exit_code}
    fontFamily={prefs.terminal_font_family} fontSize={prefs.terminal_font_size}
    lineHeight={prefs.terminal_line_height} copyOnSelect={prefs.terminal_copy_on_select}
    subscribe={(write, size) => {
      const release = client.ptyAttach({ ...params, last_byte_offset: 0 }, write, result => size(result.cols, result.rows));
      return () => { release().catch(error => onError(error.message)); };
    }}
    onInput={data => {
      try {
        client.ptyWriteInput(session.pty_id, data);
      } catch (error) {
        onError((error as Error).message);
      }
    }}
    onResize={(cols, rows, take_control) => client.ptyResize({ ...params, cols, rows, take_control })
      .catch(error => onError(error.message))} />;
}
