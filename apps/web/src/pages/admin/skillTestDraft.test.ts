import { describe, expect, it } from 'vitest';
import { blankQuestion, blankTest, problemsWith, toBody, type Draft } from './skillTestDraft';

const filled = (): Draft => ({
  ...blankTest(),
  skill: { id: 's1', name: 'Guard duty' },
  title: ' Guard basics ',
  questions: blankTest().questions.map((q, i) => ({ ...q, text: `Question number ${i + 1}?`, options: ['Yes', 'No'] })),
});

describe('skill test drafts', () => {
  it('starts incomplete and becomes saveable once filled in', () => {
    expect(problemsWith(blankTest()).length).toBeGreaterThan(0);
    expect(problemsWith(filled())).toEqual([]);
  });
  it('needs as many questions as are asked, and different options', () => {
    expect(problemsWith({ ...filled(), questionsAsked: '9' })).toContain('Write at least 9 questions.');
    const d = filled();
    d.questions[1] = { ...d.questions[1], options: ['Yes', ' yes'] };
    expect(problemsWith(d)).toContain('Question 2 has the same option twice.');
  });
  it('never reuses a question id', () => {
    const qs = blankTest().questions.filter((q) => q.id !== 'q2');
    expect(qs.map((q) => q.id)).not.toContain(blankQuestion(qs).id);
  });
  it('trims text, and sends the skill only for a new test', () => {
    expect(toBody(filled(), false)).toMatchObject({ skillId: 's1', title: 'Guard basics', description: null, passPercent: 70, questionsAsked: 4 });
    expect(toBody(filled(), true)).not.toHaveProperty('skillId');
  });
});
