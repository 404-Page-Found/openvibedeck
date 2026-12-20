import type { PullRequest } from '../github/types.js';

/** What auto mode remembers about the last time it drove a PR. */
export interface DriveRecord {
  drivenAt: number;
  attempts: number;
}

/**
 * Decides whether auto mode should (re-)queue a PR that matches the filters.
 * A PR is driven once, then again only when something new needs attention:
 * a review submitted after the last run, or failing checks. `maxAttempts`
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
  if (pr.latestReviewAt !== undefined && Date.parse(pr.latestReviewAt) > record.drivenAt) return true;
  return pr.checkStatus === 'failing';
}
