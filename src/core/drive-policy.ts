import type { PullRequest } from '../github/types.js';

/** What auto mode remembers about the last time it drove a PR. */
export interface DriveRecord {
  /** When the last run finished; PR data fetched before this is stale. */
  drivenAt: number;
  /** When the last run started; reviews submitted after this were not seen by it. */
  feedbackSeenAt: number;
  attempts: number;
}

/**
 * Decides whether auto mode should (re-)queue a PR that matches the filters.
 * A PR is driven once, then again only when something new needs attention:
 * a review submitted after the last run started, or failing checks. Cancelled
 * runs count as attempts, so a cancelled PR is not simply queued again. `maxAttempts`
 * bounds the total so a PR the agent cannot fix does not loop forever.
 */
export function shouldAutoDrive(
  pr: PullRequest,
  record: DriveRecord | undefined,
  maxAttempts: number,
): boolean {
  if (pr.isFork) return false;
  if (!record) return true;
  if (record.attempts >= maxAttempts) return false;
  if (pr.latestReviewAt !== undefined && Date.parse(pr.latestReviewAt) > record.feedbackSeenAt) return true;
  return pr.checkStatus === 'failing';
}
