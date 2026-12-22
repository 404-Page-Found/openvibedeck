import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config/schema.js';
import { matchesPullRequestFilter, toPullRequestQuery, type PullRequestFilter } from '../src/core/filters.js';
import type { PullRequest } from '../src/github/types.js';

const pr = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  number: 1,
  title: 'Add feature',
  author: 'alice',
  labels: ['enhancement', 'agent'],
  isDraft: false,
  reviewState: 'changes_requested',
  checkStatus: 'failing',
  headRef: 'feature',
  baseRef: 'main',
  headSha: 'abc',
  url: 'https://github.com/acme/app/pull/1',
  isFork: false,
  hasMergeConflicts: false,
  ...overrides,
});

const filter = (overrides: Partial<PullRequestFilter> = {}): PullRequestFilter => ({
  ...parseConfig({}).filters.pullRequests,
  ...overrides,
});

describe('toPullRequestQuery', () => {
  it('sends only criteria GitHub can apply exactly', () => {
    expect(toPullRequestQuery(filter())).toBeUndefined();
    expect(toPullRequestQuery(filter({ authors: ['alice'], labels: ['a', 'b'], baseBranches: ['main'] }))).toEqual({
      author: 'alice',
      labels: ['a', 'b'],
      base: 'main',
    });
    expect(toPullRequestQuery(filter({ authors: ['alice', 'bob'], anyLabels: ['a'], baseBranches: ['main', 'dev'] }))).toBeUndefined();
  });
});

describe('matchesPullRequestFilter', () => {
  it('matches everything except drafts by default', () => {
    expect(matchesPullRequestFilter(pr(), filter())).toBe(true);
    expect(matchesPullRequestFilter(pr({ isDraft: true }), filter())).toBe(false);
    expect(matchesPullRequestFilter(pr({ isDraft: true }), filter({ includeDrafts: true }))).toBe(true);
  });

  it('requires all `labels`, case-insensitively', () => {
    expect(matchesPullRequestFilter(pr(), filter({ labels: ['Agent', 'enhancement'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr(), filter({ labels: ['agent', 'bug'] }))).toBe(false);
  });

  it('requires at least one of `anyLabels`', () => {
    expect(matchesPullRequestFilter(pr(), filter({ anyLabels: ['bug', 'agent'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr(), filter({ anyLabels: ['bug'] }))).toBe(false);
    expect(matchesPullRequestFilter(pr({ labels: [] }), filter({ anyLabels: ['bug'] }))).toBe(false);
  });

  it('rejects any of `excludeLabels`', () => {
    expect(matchesPullRequestFilter(pr(), filter({ excludeLabels: ['wontfix'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr(), filter({ excludeLabels: ['wontfix', 'AGENT'] }))).toBe(false);
  });

  it('filters by author', () => {
    expect(matchesPullRequestFilter(pr(), filter({ authors: ['Alice', 'bob'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr(), filter({ authors: ['bob'] }))).toBe(false);
    expect(matchesPullRequestFilter(pr(), filter({ excludeAuthors: ['alice'] }))).toBe(false);
    expect(matchesPullRequestFilter(pr({ author: 'dependabot[bot]' }), filter({ excludeAuthors: ['alice'] }))).toBe(true);
  });

  it('filters by review state and check status', () => {
    expect(matchesPullRequestFilter(pr(), filter({ reviewStates: ['changes_requested', 'approved'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr(), filter({ reviewStates: ['approved'] }))).toBe(false);
    expect(matchesPullRequestFilter(pr(), filter({ checkStatuses: ['failing'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr({ checkStatus: 'pending' }), filter({ checkStatuses: ['failing'] }))).toBe(false);
  });

  it('filters by base branch', () => {
    expect(matchesPullRequestFilter(pr(), filter({ baseBranches: ['main'] }))).toBe(true);
    expect(matchesPullRequestFilter(pr({ baseRef: 'release' }), filter({ baseBranches: ['main'] }))).toBe(false);
  });

  it('requires every criterion to hold at once', () => {
    const combined = filter({ labels: ['agent'], authors: ['alice'], checkStatuses: ['failing'] });
    expect(matchesPullRequestFilter(pr(), combined)).toBe(true);
    expect(matchesPullRequestFilter(pr({ checkStatus: 'passing' }), combined)).toBe(false);
    expect(matchesPullRequestFilter(pr({ author: 'bob' }), combined)).toBe(false);
  });
});
