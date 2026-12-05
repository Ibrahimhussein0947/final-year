/** The editable form of a skill test, and the same checks the API makes, said in plain words before saving. */
export interface DraftQuestion { id: string; text: string; options: string[]; answer: number }
export interface Draft {
  skill: { id: string; name: string } | null; title: string; description: string; passPercent: string; questionsAsked: string;
  questions: DraftQuestion[];
}

/** Ids only have to be different within one test; existing ones are never renumbered, so statistics stay with their question. */
export function blankQuestion(existing: readonly DraftQuestion[]): DraftQuestion {
  const used = new Set(existing.map((q) => q.id));
  let n = existing.length + 1;
  while (used.has(`q${n}`)) n++;
  return { id: `q${n}`, text: '', options: ['', '', '', ''], answer: 0 };
}

export function blankTest(): Draft {
  const questions: DraftQuestion[] = [];
  for (let i = 0; i < 4; i++) questions.push(blankQuestion(questions));
  return { skill: null, title: '', description: '', passPercent: '70', questionsAsked: '4', questions };
}

export function problemsWith(d: Draft): string[] {
  const out: string[] = [];
  const asked = Number(d.questionsAsked);
  const pass = Number(d.passPercent);
  if (!d.skill) out.push('Choose a skill.');
  if (d.title.trim().length < 3) out.push('Give the test a title.');
  if (!(asked >= 3 && asked <= 30)) out.push('Ask between 3 and 30 questions.');
  if (!(pass >= 1 && pass <= 100)) out.push('The pass mark is from 1 to 100.');
  const needed = Math.max(4, asked || 0);
  if (d.questions.length < needed) out.push(`Write at least ${needed} questions.`);
  d.questions.forEach((q, i) => {
    const options = q.options.map((o) => o.trim().toLowerCase());
    if (q.text.trim().length < 5) out.push(`Question ${i + 1} needs its wording (5 characters or more).`);
    else if (options.some((o) => !o)) out.push(`Question ${i + 1} has an empty option.`);
    else if (new Set(options).size !== options.length) out.push(`Question ${i + 1} has the same option twice.`);
  });
  return out;
}

/** The skill of an existing test cannot be changed, so it is not sent when editing. */
export function toBody(d: Draft, editing: boolean) {
  return {
    ...(editing ? {} : { skillId: d.skill?.id }),
    title: d.title.trim(),
    description: d.description.trim() || null,
    passPercent: Number(d.passPercent),
    questionsAsked: Number(d.questionsAsked),
    questions: d.questions.map((q) => ({ id: q.id, text: q.text.trim(), options: q.options.map((o) => o.trim()), answer: q.answer })),
  };
}
