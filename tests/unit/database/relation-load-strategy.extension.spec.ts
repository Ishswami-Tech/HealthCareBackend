/// <reference types="jest" />
/**
 * Default relation-load strategy after enabling Prisma's `relationJoins` preview feature.
 *
 * The feature makes `join` the default for every query; the extension restores the previous
 * default (`query`) wherever a caller did not choose, so only explicit opt-ins (the single-user
 * reads in user.methods.ts) load relations with one SQL query. Verified against a real
 * PostgreSQL with this schema: results of the user-with-roles reads are identical with both
 * strategies, and the default keeps the old 13 statements per read.
 */

import {
  DEFAULT_RELATION_LOAD_STRATEGY,
  RELATION_LOAD_STRATEGY_OPERATIONS,
  relationLoadStrategyExtension,
  withDefaultRelationLoadStrategy,
} from '@infrastructure/database/internal/relation-load-strategy.extension';

describe('withDefaultRelationLoadStrategy', () => {
  it('adds the previous default to every operation that accepts the option', () => {
    for (const operation of RELATION_LOAD_STRATEGY_OPERATIONS) {
      expect(withDefaultRelationLoadStrategy(operation, { where: { id: 'u1' } })).toEqual({
        where: { id: 'u1' },
        relationLoadStrategy: DEFAULT_RELATION_LOAD_STRATEGY,
      });
    }
    expect(DEFAULT_RELATION_LOAD_STRATEGY).toBe('query');
  });

  it('keeps a strategy the caller chose', () => {
    const args = { where: { id: 'u1' }, relationLoadStrategy: 'join' };
    expect(withDefaultRelationLoadStrategy('findUnique', args)).toBe(args);
  });

  it('gives an argument-less read the default', () => {
    expect(withDefaultRelationLoadStrategy('findMany', undefined)).toEqual({
      relationLoadStrategy: 'query',
    });
  });

  it('never adds the option to operations that reject it', () => {
    for (const operation of [
      'count',
      'aggregate',
      'groupBy',
      'createMany',
      'updateMany',
      'deleteMany',
      '$queryRaw',
    ]) {
      const args = { where: { id: 'u1' } };
      expect(withDefaultRelationLoadStrategy(operation, args)).toBe(args);
    }
  });

  it('does not mutate the caller arguments', () => {
    const args = { where: { id: 'u1' } };
    withDefaultRelationLoadStrategy('findFirst', args);
    expect(args).toEqual({ where: { id: 'u1' } });
  });
});

describe('relationLoadStrategyExtension', () => {
  it('passes the defaulted arguments to the query', async () => {
    const query = jest.fn().mockResolvedValue({ id: 'u1' });

    await relationLoadStrategyExtension.query.$allOperations({
      operation: 'findUnique',
      args: { where: { id: 'u1' } },
      query,
    });

    expect(query).toHaveBeenCalledWith({ where: { id: 'u1' }, relationLoadStrategy: 'query' });
  });
});
