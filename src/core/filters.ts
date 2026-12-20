import type { CheckStatus, PullRequest, PullRequestQuery, ReviewState } from '../github/types.js';

export interface PullRequestFilter {
  /** The PR must carry every one of these labels. */
  labels: string[];
  /** The PR must carry at least one of these labels (when non-empty). */
  anyLabels: string[];
  /** The PR must carry none of these labels. */
  excludeLabels: string[];
  /** Allowed authors (when non-empty). */
  authors: string[];
  excludeAuthors: string[];
  /** Allowed review states (when non-empty). */
  reviewStates: ReviewState[];
  /** Allowed check statuses (when non-empty). */
  checkStatuses: CheckStatus[];
  /** Allowed base branches (when non-empty). */
  baseBranches: string[];
  includeDrafts: boolean;
}

/**
 * The part of a filter GitHub can apply itself, or undefined when there is none.
 * The result is a superset of the matches; matchesPullRequestFilter still decides.
 */
export function toPullRequestQuery(filter: PullRequestFilter): PullRequestQuery | undefined {
  const query: PullRequestQuery = {};
  if (filter.authors.length === 1) query.author = filter.authors[0];
  if (filter.labels.length > 0) query.labels = filter.labels;
  if (filter.baseBranches.length === 1) query.base = filter.baseBranches[0];
  return Object.keys(query).length > 0 ? query : undefined;
}

const lower = (values: string[]): Set<string> => new Set(values.map((value) => value.toLowerCase()));

/** True when the PR satisfies every configured criterion. Empty criteria match everything. */
export function matchesPullRequestFilter(pr: PullRequest, filter: PullRequestFilter): boolean {
  if (pr.isDraft && !filter.includeDrafts) return false;

  const labels = lower(pr.labels);
  if (!filter.labels.every((label) => labels.has(label.toLowerCase()))) return false;
  if (filter.anyLabels.length > 0 && !filter.anyLabels.some((label) => labels.has(label.toLowerCase()))) {
    return false;
  }
  if (filter.excludeLabels.some((label) => labels.has(label.toLowerCase()))) return false;

  const author = pr.author.toLowerCase();
  if (filter.authors.length > 0 && !lower(filter.authors).has(author)) return false;
  if (lower(filter.excludeAuthors).has(author)) return false;

  if (filter.reviewStates.length > 0 && !filter.reviewStates.includes(pr.reviewState)) return false;
  if (filter.checkStatuses.length > 0 && !filter.checkStatuses.includes(pr.checkStatus)) return false;
  if (filter.baseBranches.length > 0 && !filter.baseBranches.includes(pr.baseRef)) return false;

  return true;
}
