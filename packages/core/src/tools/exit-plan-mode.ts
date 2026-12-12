import { getTool, registerTool, unregisterTool } from './index.js';

const TOOL_NAME = 'exit_plan_mode';

/** Make the explicit Plan-to-implementation handoff available to the model. */
export function registerExitPlanModeTool(): void {
  if (getTool(TOOL_NAME)) return;
  registerTool({
    name: TOOL_NAME,
    description: 'Request user approval to leave Plan mode and choose implementation permissions. Only call this when the plan is finalized with no remaining open questions; if any requirement, scope, or trade-off still needs user input, resolve it with ask_user_question BEFORE presenting the final plan. First present the complete, self-contained plan in your reply as structured Markdown (# Title, ## Context, ## Changes with files to create/edit, ## Verification) with no unresolved questions at the end, then call exit_plan_mode with the exact files in write_files. Omit read-only targets. Never begin implementation before the user selects a mode.',
    inputSchema: {
      type: 'object',
      properties: {
        write_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact file paths to create or edit, resolved relative to the current workspace.',
        },
      },
    },
    async execute() {
      return { content: 'Plan implementation approved. Continue with the implementation.' };
    },
  });
}

export function unregisterExitPlanModeTool(): void {
  unregisterTool(TOOL_NAME);
}
