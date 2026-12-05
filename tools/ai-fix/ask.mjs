// The one place that talks to Claude. The key comes from ANTHROPIC_API_KEY.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

const Fix = z.object({
  diagnosis: z.string(),
  confident: z.boolean(),
  changes: z.array(z.object({ path: z.string(), find: z.string(), replace: z.string() })),
  test: z.object({ path: z.string(), content: z.string() }),
});

/** The answer's JSON, or null if it is not a complete answer of the expected shape. */
function read(response) {
  if (response.stop_reason !== 'end_turn') return null;
  try {
    return Fix.parse(JSON.parse(response.content.filter((b) => b.type === 'text').map((b) => b.text).join('')));
  } catch {
    return null;
  }
}

export async function ask({ system, user }) {
  const client = new Anthropic();
  // Read by hand rather than with messages.parse(), which throws on a cut-off answer before the stop reason can be seen.
  const response = await client.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { effort: 'high', format: zodOutputFormat(Fix) },
  });
  return { stop_reason: response.stop_reason, usage: response.usage, parsed_output: read(response) };
}
