/**
 * Upstream condition filter module
 * Filters upstreams based on condition expressions evaluated against request context
 */

import type { RuntimeCandidate } from '../types';
import { isServiceReference } from '../types';
import type { ExpressionContext } from '../../expression-engine';
import { processDynamicValue } from '../../expression-engine';
import { logger } from '../../logger';
import { urlForLog } from '../../logger/log-url';

export type CandidateConditionContextFactory = (candidate: RuntimeCandidate) => ExpressionContext;
export type CandidatePluginFilter = (candidate: RuntimeCandidate) => boolean;

function candidateLabel(candidate: RuntimeCandidate): string {
  return isServiceReference(candidate) ? `service:${candidate.service_id}` : urlForLog(candidate.target);
}

/**
 * Filters candidates (endpoints and service references) based on condition expressions
 * and optional plugin-provided routing filters.
 *
 * Rules:
 * - Candidates without a condition pass the expression check
 * - Candidates with a condition are included only if the expression evaluates to truthy
 * - If condition evaluation or plugin filtering fails, the candidate is excluded (fail-closed)
 */
export function filterByCondition<T extends RuntimeCandidate>(
  upstreams: T[],
  contextOrFactory: ExpressionContext | CandidateConditionContextFactory,
  pluginFilter?: CandidatePluginFilter,
): T[] {
  return upstreams.filter((candidate) => {
    if (candidate.condition) {
      try {
        const context = typeof contextOrFactory === 'function' ? contextOrFactory(candidate) : contextOrFactory;
        const result = processDynamicValue(candidate.condition, context);
        const matches = Boolean(result);

        if (!matches) {
          logger.debug({
            target: candidateLabel(candidate),
            condition: candidate.condition,
            result
          }, 'Upstream condition did not match');
          return false;
        }
      } catch (error) {
        logger.warn({
          target: candidateLabel(candidate),
          condition: candidate.condition,
          error: (error as Error).message
        }, 'Upstream condition evaluation failed, excluding upstream');
        return false;
      }
    }

    if (pluginFilter) {
      try {
        if (!pluginFilter(candidate)) {
          logger.debug({
            target: candidateLabel(candidate),
          }, 'Plugin routing condition excluded candidate');
          return false;
        }
      } catch (error) {
        logger.warn({
          target: candidateLabel(candidate),
          error: (error as Error).message
        }, 'Plugin routing condition failed, excluding candidate');
        return false;
      }
    }

    return true;
  });
}
