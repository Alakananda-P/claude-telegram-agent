/** MCP Workspace tools for Myra Remote PC Agent (Prototype). */
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { SessionAccessError, type toolResult as sharedToolResult } from './sessions.js';
import { RemotePcError, type RemotePcService } from './remote-pc.js';

const NAMES = [
  'pc_connect',
  'pc_disconnect',
  'pc_status',
  'pc_screenshot',
  'pc_mouse',
  'pc_keyboard',
  'pc_list_dir',
  'pc_read_file',
  'pc_write_file',
  'pc_delete_file',
  'pc_exec',
  'pc_revert_list',
  'pc_revert',
];

export const REMOTE_PC_TOOL_NAMES = NAMES.map(n => 'mcp__workspace__' + n);

export const REMOTE_PC_PROMPT = '\nRemote PC Agent (Windows PC control over cloudflared WebSocket): check pc_status first; if disconnected and the owner gives a tunnel URL + sessionId + PIN, call pc_connect. '
  + 'pc_screenshot saves the live PC screen image into tmp/pc/ — read that PNG with Read to see what is on screen before clicking with pc_mouse or typing with pc_keyboard. '
  + 'Almost full access: screen capture, mouse, keyboard, file reading/listing and safe read-only commands execute directly; file writes (pc_write_file), deletes (pc_delete_file) and destructive/system commands (pc_exec) automatically stage an inline Approve/Cancel button in Telegram (wait for the owner to tap Approve). '
  + 'Every file write/delete is snapshotted on the PC beforehand; use pc_revert_list and pc_revert to undo changes.';

type Result = ReturnType<typeof sharedToolResult>;

export function remotePcTools(
  service: (() => RemotePcService) | undefined,
  toolResult: (work: () => unknown | Promise<unknown>) => Result,
  projectRoot: string
) {
  const run = (work: (pc: RemotePcService) => Promise<unknown>) => toolResult(async () => {
    if (!service) throw new SessionAccessError('Remote PC tools are unavailable in this context.');
    try { return await work(service()); }
    catch (err) {
      if (err instanceof RemotePcError) throw new SessionAccessError(err.message);
      throw err;
    }
  });

  const read = { alwaysLoad: true, annotations: { readOnlyHint: true, openWorldHint: true } };
  const direct = { alwaysLoad: true, annotations: { destructiveHint: false, openWorldHint: true } };
  const staged = { alwaysLoad: true, annotations: { destructiveHint: true, openWorldHint: true } };

  return [
    tool('pc_status', 'Check whether a Windows PC agent is currently connected, its hostname, platform, and pending approval count.', {}, () => run(pc => pc.status()), read),
    tool('pc_connect', 'Connect to a Windows PC running myra-pc-agent.mjs using its WebSocket/cloudflared URL, Session ID and 6-digit PIN.', { url: z.string().min(8).max(300), session_id: z.string().min(1).max(64), pin: z.string().min(4).max(32) }, a => run(pc => pc.connect(a.url, a.session_id, a.pin)), direct),
    tool('pc_disconnect', 'Disconnect the active Remote PC session and clear the saved tunnel credentials.', {}, () => run(pc => pc.disconnect(true)), direct),
    tool('pc_screenshot', 'Capture a live PNG screenshot of the connected Windows PC screen and save it to tmp/pc/ inside the current project.', {}, () => run(pc => pc.screenshot(projectRoot)), read),
    tool('pc_mouse', 'Control the Windows PC mouse cursor: move, click, double_click, right_click, or scroll at optional screen coordinates (x, y).', { action: z.enum(['move', 'click', 'double_click', 'right_click', 'scroll']), x: z.number().int().min(0).max(20000).optional(), y: z.number().int().min(0).max(20000).optional(), delta: z.number().int().min(-2400).max(2400).optional() }, a => run(pc => pc.mouse(a)), direct),
    tool('pc_keyboard', 'Send text typing or SendKeys shortcuts (e.g. "{ENTER}", "^c", "%{TAB}") to the active window on the connected Windows PC.', { action: z.enum(['type', 'key']), text: z.string().max(4000).optional(), key: z.string().max(200).optional() }, a => run(pc => pc.keyboard(a)), direct),
    tool('pc_list_dir', 'List files and subdirectories in a folder on the connected Windows PC.', { path: z.string().max(500).optional() }, a => run(pc => pc.listDir(a.path)), read),
    tool('pc_read_file', 'Read a file from the connected Windows PC (utf8 text or base64, bounded by max_bytes).', { path: z.string().min(1).max(500), max_bytes: z.number().int().min(1).max(2_097_152).optional() }, a => run(pc => pc.readFile(a.path, a.max_bytes)), read),
    tool('pc_write_file', 'Propose writing or overwriting a file on the connected Windows PC. Snapshots any existing file beforehand for revert, and shows the owner an inline Approve/Cancel button before applying.', { path: z.string().min(1).max(500), content: z.string().max(1_000_000), encoding: z.enum(['utf8', 'base64']).default('utf8'), reason: z.string().min(1).max(300).default('Write file on PC') }, a => run(pc => pc.writeFile(a.path, a.content, a.encoding, a.reason)), staged),
    tool('pc_delete_file', 'Propose deleting a file on the connected Windows PC. Snapshots the original file beforehand for revert, and shows the owner an inline Approve/Cancel button before deleting.', { path: z.string().min(1).max(500), reason: z.string().min(1).max(300).default('Delete file on PC') }, a => run(pc => pc.deleteFile(a.path, a.reason)), staged),
    tool('pc_exec', 'Run a PowerShell or CMD command on the connected Windows PC. Safe read-only commands execute directly; mutating, piped, or destructive commands stage an inline Approve/Cancel button first.', { command: z.string().min(1).max(2000), shell: z.enum(['powershell', 'cmd']).default('powershell'), reason: z.string().min(1).max(300).default('Run command on PC') }, a => run(pc => pc.exec(a.command, a.shell, a.reason)), staged),
    tool('pc_revert_list', 'List recent Remote PC file mutations and their snapshot/revert status.', { limit: z.number().int().min(1).max(100).default(20) }, a => run(pc => pc.revertList(a.limit)), read),
    tool('pc_revert', 'Revert a Remote PC file write/overwrite/delete using its pre-mutation snapshot (pass action_id from pc_revert_list, or omit / pass "last" to undo the latest applied change).', { action_id: z.string().max(64).optional() }, a => run(pc => pc.revert(a.action_id)), direct),
  ];
}
