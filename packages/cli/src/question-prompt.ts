import type { UserQuestion } from '@shenlan/core';

export interface QuestionAnswer {
  selectedIndices: number[];
  otherText: string;
  otherSelected: boolean;
}

export interface QuestionPromptState {
  questions: UserQuestion[];
  currentIndex: number;
  cursors: number[];
  answers: QuestionAnswer[];
  typingOther: boolean;
}

export interface QuestionKeyInput {
  input: string;
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  tab?: boolean;
  return?: boolean;
  escape?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

export type QuestionStepOutcome =
  | { type: 'update'; state: QuestionPromptState }
  | { type: 'submit'; result: string }
  | { type: 'cancel' }
  | { type: 'noop' };

export function createQuestionPromptState(questions: UserQuestion[]): QuestionPromptState {
  return {
    questions,
    currentIndex: 0,
    cursors: questions.map(() => 0),
    answers: questions.map(() => ({ selectedIndices: [], otherText: '', otherSelected: false })),
    typingOther: false,
  };
}

export function isQuestionAnswered(question: UserQuestion, answer: QuestionAnswer): boolean {
  const hasOption = answer.selectedIndices.some(idx => idx >= 0 && idx < question.options.length);
  return hasOption || (answer.otherSelected && answer.otherText.trim().length > 0);
}

export function serializeQuestionAnswers(state: QuestionPromptState): Record<string, string | string[]> {
  const answers: Record<string, string | string[]> = {};
  for (let i = 0; i < state.questions.length; i++) {
    const q = state.questions[i]!;
    const ans = state.answers[i]!;
    const labels = ans.selectedIndices
      .filter(idx => idx >= 0 && idx < q.options.length)
      .map(idx => q.options[idx]!.label);
    const other = ans.otherSelected ? ans.otherText.trim() : '';
    if (other) labels.push(other);
    answers[q.question] = q.multiSelect ? labels : (labels[0] ?? '');
  }
  return answers;
}

export function formatQuestionConfirmResult(state: QuestionPromptState): string {
  return 'answers:' + JSON.stringify(serializeQuestionAnswers(state));
}

function cloneState(state: QuestionPromptState): QuestionPromptState {
  return {
    questions: state.questions,
    currentIndex: state.currentIndex,
    cursors: [...state.cursors],
    answers: state.answers.map(a => ({
      selectedIndices: [...a.selectedIndices],
      otherText: a.otherText,
      otherSelected: a.otherSelected,
    })),
    typingOther: state.typingOther,
  };
}

function advanceOrSubmit(next: QuestionPromptState): QuestionStepOutcome {
  if (next.currentIndex < next.questions.length - 1) {
    next.currentIndex += 1;
    next.typingOther = false;
    return { type: 'update', state: next };
  }
  return { type: 'submit', result: formatQuestionConfirmResult(next) };
}

function toggleIndex(indices: number[], idx: number): number[] {
  return indices.includes(idx)
    ? indices.filter(item => item !== idx)
    : [...indices, idx].sort((a, b) => a - b);
}

/** Pure state transition for Claude Code CLI style multi-question interactive prompt. */
export function stepQuestionPrompt(state: QuestionPromptState, key: QuestionKeyInput): QuestionStepOutcome {
  const q = state.questions[state.currentIndex];
  const ans = state.answers[state.currentIndex];
  if (!q || !ans) return { type: 'noop' };

  const otherIdx = q.options.length;
  const totalOptions = otherIdx + 1;
  const cursor = state.cursors[state.currentIndex] ?? 0;

  if (state.typingOther) {
    const next = cloneState(state);
    const nextAns = next.answers[next.currentIndex]!;
    if (key.backspace || key.delete) {
      nextAns.otherText = nextAns.otherText.slice(0, -1);
      return { type: 'update', state: next };
    }
    if (key.escape) {
      next.typingOther = false;
      if (!nextAns.otherText.trim()) nextAns.otherSelected = false;
      return { type: 'update', state: next };
    }
    if (key.return) {
      const trimmed = nextAns.otherText.trim();
      next.typingOther = false;
      if (!trimmed) {
        nextAns.otherSelected = false;
        return { type: 'update', state: next };
      }
      nextAns.otherSelected = true;
      if (!q.multiSelect) {
        nextAns.selectedIndices = [];
        return advanceOrSubmit(next);
      }
      return { type: 'update', state: next };
    }
    if (key.input && !key.ctrl && !key.meta) {
      nextAns.otherText += key.input;
      return { type: 'update', state: next };
    }
    return { type: 'noop' };
  }

  if (key.escape) return { type: 'cancel' };

  if (key.upArrow || key.downArrow) {
    const next = cloneState(state);
    const delta = key.upArrow ? -1 : 1;
    next.cursors[next.currentIndex] = (cursor + delta + totalOptions) % totalOptions;
    return { type: 'update', state: next };
  }

  if ((key.leftArrow || key.rightArrow || key.tab) && state.questions.length > 1) {
    const next = cloneState(state);
    const delta = key.leftArrow ? -1 : 1;
    next.currentIndex = (next.currentIndex + delta + state.questions.length) % state.questions.length;
    return { type: 'update', state: next };
  }

  if (/^[1-9]$/u.test(key.input)) {
    const idx = Number(key.input) - 1;
    if (idx < 0 || idx >= totalOptions) return { type: 'noop' };
    const next = cloneState(state);
    next.cursors[next.currentIndex] = idx;
    const nextAns = next.answers[next.currentIndex]!;
    if (idx === otherIdx) {
      next.typingOther = true;
      nextAns.otherSelected = true;
      if (!q.multiSelect) nextAns.selectedIndices = [];
      return { type: 'update', state: next };
    }
    if (q.multiSelect) {
      nextAns.selectedIndices = toggleIndex(nextAns.selectedIndices, idx);
      return { type: 'update', state: next };
    }
    nextAns.selectedIndices = [idx];
    nextAns.otherSelected = false;
    return advanceOrSubmit(next);
  }

  if (key.input === ' ' && q.multiSelect) {
    const next = cloneState(state);
    const nextAns = next.answers[next.currentIndex]!;
    if (cursor === otherIdx) {
      if (nextAns.otherSelected && nextAns.otherText.trim()) {
        nextAns.otherSelected = false;
      } else {
        nextAns.otherSelected = true;
        next.typingOther = true;
      }
    } else {
      nextAns.selectedIndices = toggleIndex(nextAns.selectedIndices, cursor);
    }
    return { type: 'update', state: next };
  }

  if (key.return) {
    const next = cloneState(state);
    const nextAns = next.answers[next.currentIndex]!;
    if (cursor === otherIdx) {
      if (!nextAns.otherText.trim() || (!q.multiSelect && !nextAns.otherSelected)) {
        next.typingOther = true;
        nextAns.otherSelected = true;
        if (!q.multiSelect) nextAns.selectedIndices = [];
        return { type: 'update', state: next };
      }
      return advanceOrSubmit(next);
    }
    if (q.multiSelect) {
      if (!isQuestionAnswered(q, nextAns)) {
        nextAns.selectedIndices = [cursor];
      }
      return advanceOrSubmit(next);
    }
    nextAns.selectedIndices = [cursor];
    nextAns.otherSelected = false;
    return advanceOrSubmit(next);
  }

  return { type: 'noop' };
}
