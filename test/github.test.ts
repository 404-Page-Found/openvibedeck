import { describe, expect, it } from 'vitest';
import { GitHub, summarizeChecks, toCheckInfo, toPullRequest } from '../src/github/github.js';
import { fakeRunner } from './helpers.js';

describe('GitHub data mapping', () => {
  it('classifies check runs and commit statuses', () => {
    expect(toCheckInfo({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }).state).toBe('passing');
    expect(toCheckInfo({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SKIPPED' }).state).toBe('passing');
    expect(toCheckInfo({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'TIMED_OUT' }).state).toBe('failing');
    expect(toCheckInfo({ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS' }).state).toBe('pending');
    expect(toCheckInfo({ __typename: 'StatusContext', context: 'deploy', state: 'PENDING' })).toEqual({
      name: 'deploy',
      state: 'pending',
      url: undefined,
    });
    expect(toCheckInfo({ __typename: 'StatusContext', context: 'deploy', state: 'ERROR' }).state).toBe('failing');
  });

  it('summarises checks with failing taking precedence over pending', () => {
    expect(summarizeChecks([])).toBe('none');
    expect(summarizeChecks([{ name: 'a', state: 'passing' }])).toBe('passing');
    expect(summarizeChecks([{ name: 'a', state: 'passing' }, { name: 'b', state: 'pending' }])).toBe('pending');
    expect(
      summarizeChecks([
        { name: 'a', state: 'pending' },
        { name: 'b', state: 'failing' },
      ]),
    ).toBe('failing');
  });

  it('maps a gh pull request to the internal model', () => {
    expect(
      toPullRequest({
        number: 4,
        title: 'Fix',
        author: { login: 'bob' },
        labels: [{ name: 'bug' }],
        isDraft: true,
        reviewDecision: 'CHANGES_REQUESTED',
        statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }],
        headRefName: 'fix',
        baseRefName: 'main',
        headRefOid: 'sha1',
        mergeable: 'CONFLICTING',
        url: 'https://github.com/acme/app/pull/4',
        isCrossRepository: true,
        latestReviews: [
          { submittedAt: '2026-01-05T00:00:00Z' },
          { submittedAt: '2026-01-09T00:00:00Z' },
          { submittedAt: '2026-01-07T00:00:00Z' },
        ],
      }),
    ).toEqual({
      number: 4,
      title: 'Fix',
      author: 'bob',
      labels: ['bug'],
      isDraft: true,
      reviewState: 'changes_requested',
      checkStatus: 'failing',
      headRef: 'fix',
      baseRef: 'main',
      headSha: 'sha1',
      url: 'https://github.com/acme/app/pull/4',
      isFork: true,
      latestReviewAt: '2026-01-09T00:00:00Z',
      hasMergeConflicts: true,
    });
  });

  it('flags only pull requests that GitHub reports as conflicting', () => {
    const raw = { number: 4, title: 'Fix', headRefName: 'fix', baseRefName: 'main', url: 'u' };
    expect(toPullRequest({ ...raw, mergeable: 'MERGEABLE' }).hasMergeConflicts).toBe(false);
    expect(toPullRequest({ ...raw, mergeable: 'UNKNOWN' }).hasMergeConflicts).toBe(false);
    expect(toPullRequest({ ...raw }).hasMergeConflicts).toBe(false);
  });
});

describe('GitHub client', () => {
  it('lists issues through gh with the configured filters', async () => {
    const { runner, calls } = fakeRunner(() => ({
      stdout: JSON.stringify([{ number: 1, title: 'Bug', author: null, url: 'u' }]),
    }));
    const issues = await new GitHub(runner).listIssues('acme/app', { labels: ['bug', 'agent'], assignee: '@me', limit: 20 });

    expect(issues).toEqual([{ number: 1, title: 'Bug', body: '', author: 'unknown', labels: [], url: 'u' }]);
    expect(calls[0]?.command).toBe('gh');
    expect(calls[0]?.args).toEqual([
      'issue', 'list', '--repo', 'acme/app', '--state', 'open', '--limit', '20',
      '--label', 'bug', '--label', 'agent', '--assignee', '@me',
      '--json', 'number,title,body,author,labels,url',
    ]);
  });

  it('passes a pull request query to gh', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: '[]' }));
    await new GitHub(runner).listPullRequests('acme/app', 50, { author: 'alice', labels: ['a', 'b'], base: 'main' });
    expect(calls[0]?.args).toEqual([
      'pr', 'list', '--repo', 'acme/app', '--state', 'open', '--limit', '50',
      '--author', 'alice', '--label', 'a', '--label', 'b', '--base', 'main',
      '--json',
      'number,title,author,labels,isDraft,reviewDecision,statusCheckRollup,headRefName,baseRefName,headRefOid,mergeable,url,isCrossRepository,latestReviews',
    ]);
  });

  it('follows pagination of review threads and of the comments in a thread', async () => {
    const comment = (body: string) => ({ author: { login: 'r' }, body });
    const threadPage = (nodes: object[], endCursor?: string) => ({
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: endCursor !== undefined, endCursor }, nodes } } } },
    });
    const { runner, calls } = fakeRunner((spec) => {
      if (spec.args[0] !== 'api') {
        return { stdout: JSON.stringify({ number: 4, title: 'Fix', headRefName: 'fix', baseRefName: 'main', url: 'u' }) };
      }
      const variable = (name: string) => spec.args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
      if (variable('id') === 'T1') {
        expect(variable('cursor')).toBe('c-comments');
        return { stdout: JSON.stringify({ data: { node: { comments: { pageInfo: { hasNextPage: false }, nodes: [comment('second')] } } } }) };
      }
      return {
        stdout: JSON.stringify(
          variable('cursor') === 'c-threads'
            ? threadPage([{ id: 'T2', isResolved: false, path: 'b.ts', line: 2, comments: { nodes: [comment('late')] } }])
            : threadPage(
                [
                  { id: 'T0', isResolved: true, path: 'r.ts', line: 1, comments: { pageInfo: { hasNextPage: true, endCursor: 'x' }, nodes: [comment('done')] } },
                  { id: 'T1', isResolved: false, path: 'a.ts', line: 1, comments: { pageInfo: { hasNextPage: true, endCursor: 'c-comments' }, nodes: [comment('first')] } },
                ],
                'c-threads',
              ),
        ),
      };
    });

    const detail = await new GitHub(runner).getPullRequest('acme/app', 4);

    expect(detail.threads).toEqual([
      { id: 'T1', path: 'a.ts', line: 1, comments: [{ author: 'r', body: 'first' }, { author: 'r', body: 'second' }] },
      { id: 'T2', path: 'b.ts', line: 2, comments: [{ author: 'r', body: 'late' }] },
    ]);
    // Two thread pages and one extra comment page; the resolved thread is not expanded.
    expect(calls.filter((call) => call.args[0] === 'api')).toHaveLength(3);
  });

  it('adds unresolved thread counts to listed PRs with one batched GraphQL request', async () => {
    const { runner, calls } = fakeRunner((spec) =>
      spec.args[0] === 'api'
        ? {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pr1: { reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }, { isResolved: false }] } },
                  pr2: { reviewThreads: { nodes: [{ isResolved: true }] } },
                },
              },
            }),
          }
        : {
            stdout: JSON.stringify([
              { number: 1, title: 'A', headRefName: 'a', baseRefName: 'main', url: 'u1' },
              { number: 2, title: 'B', headRefName: 'b', baseRefName: 'main', url: 'u2' },
            ]),
          },
    );
    const counts = await new GitHub(runner).unresolvedThreadCounts('acme/app', [1, 2]);

    expect([...counts]).toEqual([
      [1, 2],
      [2, 0],
    ]);
    const countCall = calls.find((call) => call.args[0] === 'api');
    expect(calls.filter((call) => call.args[0] === 'api')).toHaveLength(1);
    expect(countCall?.args).toContain('owner=acme');
    expect(countCall?.args.join(' ')).toContain('pr1: pullRequest(number:1)');
    expect(countCall?.args.join(' ')).toContain('pr2: pullRequest(number:2)');
  });

  it('splits large thread-count lookups into batches', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: JSON.stringify({ data: { repository: {} } }) }));
    const numbers = Array.from({ length: 120 }, (_, i) => i + 1);
    await new GitHub(runner).unresolvedThreadCounts('acme/app', numbers);

    const queries = calls.filter((call) => call.args[0] === 'api').map((call) => call.args.join(' '));
    const aliasCounts = queries.map((query) => (query.match(/pullRequest\(number:/g) ?? []).length);
    expect(aliasCounts).toEqual([50, 50, 20]);
  });

  it('lists PRs without fetching thread counts', async () => {
    const { runner, calls } = fakeRunner(() => ({
      stdout: JSON.stringify([{ number: 1, title: 'A', headRefName: 'a', baseRefName: 'main', url: 'u1' }]),
    }));
    const prs = await new GitHub(runner).listPullRequests('acme/app', 50);

    expect(prs[0]?.unresolvedThreads).toBeUndefined();
    expect(calls.filter((call) => call.args[0] === 'api')).toHaveLength(0);
  });

  it('keeps only unresolved review threads', async () => {
    const { runner } = fakeRunner((spec) =>
      spec.args[0] === 'api'
        ? {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      nodes: [
                        { isResolved: true, path: 'a.ts', line: 1, comments: { nodes: [{ author: { login: 'r' }, body: 'old' }] } },
                        { id: 'T9', isResolved: false, path: 'b.ts', line: null, comments: { nodes: [{ author: { login: 'r' }, body: 'new' }] } },
                      ],
                    },
                  },
                },
              },
            }),
          }
        : { stdout: JSON.stringify({ number: 4, title: 'Fix', headRefName: 'fix', baseRefName: 'main', url: 'u', body: 'b' }) },
    );
    const detail = await new GitHub(runner).getPullRequest('acme/app', 4);
    expect(detail.threads).toEqual([{ id: 'T9', path: 'b.ts', line: undefined, comments: [{ author: 'r', body: 'new' }] }]);
    expect(detail.body).toBe('b');
  });

  it('resolves a review thread by its node ID', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: '{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}' }));
    await new GitHub(runner).resolveReviewThread('PRRT_1');
    expect(calls[0]?.args.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(calls[0]?.args).toContain('id=PRRT_1');
    expect(calls[0]?.args.some((arg) => arg.includes('resolveReviewThread(input:{threadId:$id})'))).toBe(true);
  });

  it('fails when GitHub does not confirm the thread is resolved', async () => {
    const { runner } = fakeRunner(() => ({ stdout: '{"data":{"resolveReviewThread":{"thread":{"isResolved":false}}}}' }));
    await expect(new GitHub(runner).resolveReviewThread('PRRT_1')).rejects.toThrow('did not confirm');
  });

  it('fails when the resolve mutation returns GraphQL errors', async () => {
    const { runner } = fakeRunner(() => ({ stdout: '{"data":null,"errors":[{"message":"Forbidden"}]}' }));
    await expect(new GitHub(runner).resolveReviewThread('PRRT_1')).rejects.toThrow('Forbidden');
  });

  it('opens a pull request and returns its URL', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: 'Creating pull request\nhttps://github.com/acme/app/pull/9\n' }));
    const url = await new GitHub(runner).createPullRequest('acme/app', {
      head: 'ovd/issue-1', base: 'main', title: 'T', body: 'B', draft: true,
    });
    expect(url).toBe('https://github.com/acme/app/pull/9');
    expect(calls[0]?.args).toEqual([
      'pr', 'create', '--repo', 'acme/app', '--head', 'ovd/issue-1', '--base', 'main', '--title', 'T', '--body', 'B', '--draft',
    ]);
  });

  it('prefers a token from the environment and otherwise asks gh', async () => {
    const ok = fakeRunner();
    expect(await new GitHub(ok.runner).checkAuth({ GITHUB_TOKEN: 'x' })).toEqual({ ok: true, detail: 'token from GITHUB_TOKEN' });
    expect(ok.calls).toEqual([]);

    expect((await new GitHub(ok.runner).checkAuth({})).ok).toBe(true);
    expect(ok.calls[0]?.args).toEqual(['auth', 'status']);

    const loggedOut = fakeRunner(() => ({ code: 1, stderr: 'not logged in' }));
    expect((await new GitHub(loggedOut.runner).checkAuth({})).ok).toBe(false);
  });
});
