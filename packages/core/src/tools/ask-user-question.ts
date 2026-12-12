import { registerTool } from './index.js';
import type { ToolResult } from './index.js';

export const ASK_USER_QUESTION_TOOL = 'ask_user_question';

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  header: string;
  question: string;
  options: UserQuestionOption[];
  multiSelect?: boolean;
}

/** Validate and normalize raw `ask_user_question` arguments for both core and CLI UI. */
export function parseUserQuestions(raw: unknown): { questions: UserQuestion[] } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Expected an object with a non-empty "questions" array.' };
  }
  const list = (raw as Record<string, unknown>).questions;
  if (!Array.isArray(list) || list.length === 0 || list.length > 4) {
    return { error: 'Provide between 1 and 4 questions in "questions".' };
  }
  const questions: UserQuestion[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `Question ${i + 1} must be an object.` };
    }
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : '';
    const header = typeof obj.header === 'string' ? obj.header.trim() : '';
    if (!question) return { error: `Question ${i + 1} is missing non-empty "question" text.` };
    if (!Array.isArray(obj.options) || obj.options.length < 2) {
      return { error: `Question ${i + 1} must provide at least 2 options.` };
    }
    const options: UserQuestionOption[] = [];
    for (let j = 0; j < obj.options.length; j++) {
      const rawOpt = obj.options[j];
      if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) {
        return { error: `Question ${i + 1} option ${j + 1} must be an object.` };
      }
      const optObj = rawOpt as Record<string, unknown>;
      const label = typeof optObj.label === 'string' ? optObj.label.trim() : '';
      if (!label) return { error: `Question ${i + 1} option ${j + 1} is missing non-empty "label".` };
      const description = typeof optObj.description === 'string' && optObj.description.trim()
        ? optObj.description.trim()
        : undefined;
      options.push({ label, ...(description ? { description } : {}) });
    }
    questions.push({
      header: header || `Q${i + 1}`,
      question,
      options,
      multiSelect: obj.multiSelect === true,
    });
  }
  return { questions };
}

registerTool({
  name: ASK_USER_QUESTION_TOOL,
  description:
    'Ask the user 1 to 4 structured clarifying or confirmation questions with selectable options in an interactive UI. Use this whenever you need the user to confirm requirements, choose between approaches, or answer open questions—especially during exploration in Plan mode BEFORE drafting the final plan—instead of listing questions in plain text and ending your turn. In Plan mode, do NOT output a full finalized plan and call ask_user_question in the same turn, and do NOT use this tool to ask whether to start implementing the plan (call exit_plan_mode for implementation approval). When you have a clear recommendation, place it as the first option and append " (Recommended)" (or "（推荐）" in Chinese) to its label. An "Other" custom text input option is automatically provided by the UI, so do not add an "Other" option yourself.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        description: '1 to 4 structured questions to present to the user.',
        items: {
          type: 'object',
          properties: {
            header: {
              type: 'string',
              description: 'Short label shown as a chip/tab (e.g. "Auth", "Scope", "Database").',
            },
            question: {
              type: 'string',
              description: 'Clear, specific question ending with a question mark.',
            },
            multiSelect: {
              type: 'boolean',
              description: 'Set true to allow selecting multiple options; defaults to false.',
            },
            options: {
              type: 'array',
              description: '2 to 4 concrete choices for the user (UI adds "Other" automatically).',
              items: {
                type: 'object',
                properties: {
                  label: {
                    type: 'string',
                    description: 'Concise option label. Append " (Recommended)" or "（推荐）" if this is the recommended default.',
                  },
                  description: {
                    type: 'string',
                    description: 'Brief explanation of trade-offs or implications.',
                  },
                },
                required: ['label'],
              },
            },
          },
          required: ['header', 'question', 'options'],
        },
      },
    },
    required: ['questions'],
  },
  async execute(params: Record<string, unknown>): Promise<ToolResult> {
    const parsed = parseUserQuestions(params);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }
    return {
      content: 'Interactive user prompt is unavailable in this execution context; ask the user directly in text.',
      isError: true,
    };
  },
});
