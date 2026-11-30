/**
 * Keeps Prisma's application-level relation loading as the default.
 *
 * The `relationJoins` preview feature (schema.prisma) lets a read load its relations with ONE SQL
 * query (`relationLoadStrategy: 'join'`, JSON aggregation over lateral joins) instead of one query
 * per related table. Enabling the feature also makes `join` the default for every query in the
 * app. This extension restores the previous default (`query`) wherever a caller did not choose a
 * strategy, so only reads that opt in explicitly change.
 *
 * The first opt-in is the user-with-roles read (user.methods.ts): it includes all 12 role
 * relations, which with `query` costs 13 queries and up to 13 pool connections per read (traces:
 * /api/v1/user/profile ran 40 queries, two of these reads among them).
 *
 * The option exists only on the operations below (generated client types); passing it to any
 * other operation (count, aggregate, createMany, ...) is a validation error, so those are left
 * untouched.
 */

import type { PrismaArgValue } from '@infrastructure/database/internal/query-dependency-tracker';

/** Operations whose arguments accept `relationLoadStrategy`. */
export const RELATION_LOAD_STRATEGY_OPERATIONS: ReadonlySet<string> = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'create',
  'update',
  'upsert',
  'delete',
]);

/** The strategy every query used before `relationJoins` was enabled. */
export const DEFAULT_RELATION_LOAD_STRATEGY = 'query';

/**
 * `args` with `relationLoadStrategy: 'query'` added when the operation supports the option and the
 * caller did not set it; otherwise `args` unchanged.
 */
export function withDefaultRelationLoadStrategy(
  operation: string,
  args: PrismaArgValue
): PrismaArgValue {
  if (!RELATION_LOAD_STRATEGY_OPERATIONS.has(operation)) {
    return args;
  }
  if (args === undefined || args === null) {
    return { relationLoadStrategy: DEFAULT_RELATION_LOAD_STRATEGY };
  }
  if (typeof args !== 'object' || Array.isArray(args) || 'relationLoadStrategy' in args) {
    return args;
  }
  return { ...args, relationLoadStrategy: DEFAULT_RELATION_LOAD_STRATEGY };
}

export const relationLoadStrategyExtension = {
  name: 'hcb-default-relation-load-strategy',
  query: {
    async $allOperations({
      operation,
      args,
      query,
    }: {
      operation: string;
      args: PrismaArgValue;
      query: (args: PrismaArgValue) => Promise<PrismaArgValue>;
    }): Promise<PrismaArgValue> {
      return query(withDefaultRelationLoadStrategy(operation, args));
    },
  },
} as const;
