import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { partialUpdate } from '../lib/partialUpdate';
import { jobUpdateSchema } from '../modules/jobs/schema';
import { listingUpdateSchema } from '../modules/marketplace/schema';

describe('partial updates', () => {
  it('never fill in fields that were not sent', () => {
    expect(jobUpdateSchema.parse({})).toEqual({});
    expect(listingUpdateSchema.parse({})).toEqual({});
  });

  it('still validate and transform what was sent', () => {
    const schema = partialUpdate(z.object({ tags: z.array(z.string()).default([]).transform((v) => [...new Set(v)]), count: z.number().min(1).default(1) }));
    expect(schema.parse({ tags: ['a', 'a'] })).toEqual({ tags: ['a'] });
    expect(schema.safeParse({ count: 0 }).success).toBe(false);
  });
});
