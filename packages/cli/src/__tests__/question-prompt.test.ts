import { describe, it, expect } from 'vitest';
import { parseUserQuestions, isPlanToolAllowed } from '@shenlan/core';
import {
  createQuestionPromptState,
  stepQuestionPrompt,
  serializeQuestionAnswers,
} from '../question-prompt.js';

describe('parseUserQuestions', () => {
  it('normalizes valid questions and options', () => {
    const res = parseUserQuestions({
      questions: [
        {
          header: 'Auth',
          question: 'Which authentication method?',
          options: [
            { label: 'JWT', description: 'Stateless token' },
            { label: 'Session' },
          ],
        },
      ],
    });
    expect('questions' in res).toBe(true);
    if ('questions' in res) {
      expect(res.questions).toHaveLength(1);
      expect(res.questions[0]?.multiSelect).toBe(false);
    }
  });

  it('rejects empty or invalid questions payloads', () => {
    expect('error' in parseUserQuestions({ questions: [] })).toBe(true);
    expect('error' in parseUserQuestions({ questions: [{ header: 'A', question: 'Q?', options: [{ label: 'Only one' }] }] })).toBe(true);
  });

  it('allows ask_user_question in Plan mode', () => {
    expect(isPlanToolAllowed('ask_user_question', {}, '/tmp', {})).toBe(true);
  });
});

describe('stepQuestionPrompt', () => {
  const sample = [
    {
      header: 'DB',
      question: 'Which database?',
      options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
      multiSelect: false,
    },
    {
      header: 'Features',
      question: 'Which features?',
      options: [{ label: 'Auth' }, { label: 'Metrics' }],
      multiSelect: true,
    },
  ];

  it('navigates, picks single-select, toggles multi-select, and submits', () => {
    let state = createQuestionPromptState(sample);

    // Move down to SQLite and press Enter -> advances to question 2
    let out = stepQuestionPrompt(state, { input: '', downArrow: true });
    expect(out.type).toBe('update');
    if (out.type !== 'update') return;
    state = out.state;

    out = stepQuestionPrompt(state, { input: '', return: true });
    expect(out.type).toBe('update');
    if (out.type !== 'update') return;
    state = out.state;
    expect(state.currentIndex).toBe(1);

    // Toggle option 1 and option 2 with Space, then Enter to submit
    out = stepQuestionPrompt(state, { input: ' ' });
    if (out.type !== 'update') throw new Error('expected update');
    state = out.state;
    out = stepQuestionPrompt(state, { input: '', downArrow: true });
    if (out.type !== 'update') throw new Error('expected update');
    state = out.state;
    out = stepQuestionPrompt(state, { input: ' ' });
    if (out.type !== 'update') throw new Error('expected update');
    state = out.state;

    out = stepQuestionPrompt(state, { input: '', return: true });
    expect(out.type).toBe('submit');
    if (out.type === 'submit') {
      expect(out.result).toBe(
        'answers:' + JSON.stringify({ 'Which database?': 'SQLite', 'Which features?': ['Auth', 'Metrics'] }),
      );
    }
  });

  it('supports custom "Other" text input and tab switching', () => {
    let state = createQuestionPromptState(sample);

    // Quick-pick "3" ("Other" option for 2-option question)
    let out = stepQuestionPrompt(state, { input: '3' });
    expect(out.type).toBe('update');
    if (out.type !== 'update') return;
    state = out.state;
    expect(state.typingOther).toBe(true);

    for (const ch of 'DuckDB') {
      out = stepQuestionPrompt(state, { input: ch });
      if (out.type !== 'update') throw new Error('expected update');
      state = out.state;
    }
    out = stepQuestionPrompt(state, { input: '', return: true });
    expect(out.type).toBe('update');
    if (out.type !== 'update') return;
    state = out.state;
    expect(state.currentIndex).toBe(1);
    expect(serializeQuestionAnswers(state)['Which database?']).toBe('DuckDB');

    // Tab back to question 1, then Esc cancels
    out = stepQuestionPrompt(state, { input: '', leftArrow: true });
    expect(out.type).toBe('update');
    if (out.type !== 'update') return;
    state = out.state;
    expect(state.currentIndex).toBe(0);

    expect(stepQuestionPrompt(state, { input: '', escape: true })).toEqual({ type: 'cancel' });
  });
});
