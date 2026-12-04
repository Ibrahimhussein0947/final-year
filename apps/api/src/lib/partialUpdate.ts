import { z } from 'zod';

/**
 * The "change only what was sent" form of a create schema. Since zod 4, `.partial()` still applies a field's default
 * when the field is missing, which would quietly reset values on every edit, so the defaults are removed first.
 */
export function partialUpdate<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  const shape = Object.fromEntries(Object.entries(schema.shape).map(([key, field]) => [key, withoutDefault(field as z.ZodType).optional()]));
  return z.object(shape) as unknown as ReturnType<z.ZodObject<T>['partial']>;
}

function withoutDefault(field: z.ZodType): z.ZodType {
  if (field instanceof z.ZodDefault) return withoutDefault(field.unwrap() as z.ZodType);
  // `.default(x).transform(fn)` keeps the default on the input side of a pipe.
  if (field instanceof z.ZodPipe) return z.pipe(withoutDefault(field.in as z.ZodType), field.out as z.ZodType<unknown, unknown>);
  return field;
}
