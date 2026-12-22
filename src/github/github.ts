import { runChecked, type ProcessRunner } from '../util/exec.js';
import type {
  CheckInfo,
  CheckStatus,
  Comment,
  GitHubApi,
  Issue,
  IssueQuery,
  NewPullRequest,
  PullRequest,
  PullRequestDetail,
  PullRequestQuery,
  RepoInfo,
  ReviewState,
  ReviewThread,
} from './types.js';

interface RawActor {
  login?: string;
}

interface RawCheck {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
}

interface RawReview {
  author?: RawActor | null;
  state?: string;
  body?: string;
  submittedAt?: string;
}

interface RawIssue {
  number: number;
  title: string;
  body?: string;
  author?: RawActor | null;
  labels?: { name: string }[];
  url: string;
}

interface RawPullRequest extends RawIssue {
  isDraft?: boolean;
  reviewDecision?: string;
  statusCheckRollup?: RawCheck[] | null;
  headRefName: string;
  baseRefName: string;
  headRefOid?: string;
  mergeable?: string;
  isCrossRepository?: boolean;
  headRepository?: { name?: string } | null;
  headRepositoryOwner?: RawActor | null;
  maintainerCanModify?: boolean;
  latestReviews?: RawReview[] | null;
  comments?: { author?: RawActor | null; body?: string }[] | null;
}

interface RawPageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

interface RawThreadComments {
  pageInfo?: RawPageInfo;
  nodes?: { author?: RawActor | null; body?: string }[];
}

interface RawThread {
  id?: string;
  isResolved?: boolean;
  path?: string;
  line?: number | null;
  comments?: RawThreadComments;
}

interface RawThreads {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: { pageInfo?: RawPageInfo; nodes?: RawThread[] };
      };
    };
  };
}

interface RawThreadCounts {
  data?: {
    repository?: Record<string, { reviewThreads?: { nodes?: { isResolved?: boolean }[] } | null } | null>;
  };
}

interface RawThreadCommentsPage {
  data?: { node?: { comments?: RawThreadComments } };
}

const PR_LIST_FIELDS =
  'number,title,author,labels,isDraft,reviewDecision,statusCheckRollup,headRefName,baseRefName,headRefOid,mergeable,url,isCrossRepository,latestReviews';

const THREAD_COMMENTS = 'pageInfo{hasNextPage endCursor} nodes{author{login} body}';

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:100){${THREAD_COMMENTS}}}}}}}`;
const THREAD_COUNT_BATCH_SIZE = 50;

const THREAD_COMMENTS_QUERY = `query($id:ID!,$cursor:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$cursor){${THREAD_COMMENTS}}}}}`;

const RESOLVE_THREAD_MUTATION = `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}`;

const login = (actor?: RawActor | null): string => actor?.login ?? 'unknown';

export function toReviewState(decision: string | undefined): ReviewState {
  switch (decision) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'REVIEW_REQUIRED':
      return 'review_required';
    default:
      return 'none';
  }
}

const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

export function toCheckInfo(raw: RawCheck): CheckInfo {
  if (raw.__typename === 'StatusContext' || raw.state !== undefined) {
    const state =
      raw.state === 'SUCCESS'
        ? 'passing'
        : raw.state === 'PENDING' || raw.state === 'EXPECTED'
          ? 'pending'
          : 'failing';
    return { name: raw.context ?? raw.name ?? 'status', state, url: raw.targetUrl };
  }
  const state =
    raw.status !== 'COMPLETED'
      ? 'pending'
      : PASSING_CONCLUSIONS.has(raw.conclusion ?? '')
        ? 'passing'
        : 'failing';
  return { name: raw.name ?? 'check', state, url: raw.detailsUrl };
}

export function summarizeChecks(checks: CheckInfo[]): CheckStatus {
  if (checks.length === 0) return 'none';
  if (checks.some((check) => check.state === 'failing')) return 'failing';
  if (checks.some((check) => check.state === 'pending')) return 'pending';
  return 'passing';
}

function toIssue(raw: RawIssue): Issue {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? '',
    author: login(raw.author),
    labels: (raw.labels ?? []).map((label) => label.name),
    url: raw.url,
  };
}

export function toPullRequest(raw: RawPullRequest): PullRequest {
  const reviewTimes = (raw.latestReviews ?? [])
    .map((review) => review.submittedAt)
    .filter((time): time is string => typeof time === 'string')
    .sort();
  return {
    number: raw.number,
    title: raw.title,
    author: login(raw.author),
    labels: (raw.labels ?? []).map((label) => label.name),
    isDraft: raw.isDraft ?? false,
    reviewState: toReviewState(raw.reviewDecision),
    checkStatus: summarizeChecks((raw.statusCheckRollup ?? []).map(toCheckInfo)),
    headRef: raw.headRefName,
    baseRef: raw.baseRefName,
    headSha: raw.headRefOid ?? '',
    url: raw.url,
    isFork: raw.isCrossRepository ?? false,
    latestReviewAt: reviewTimes.at(-1),
    hasMergeConflicts: raw.mergeable === 'CONFLICTING',
  };
}

/** GitHub access through the `gh` CLI, which also honours GH_TOKEN / GITHUB_TOKEN. */
export class GitHub implements GitHubApi {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly cwd?: string,
  ) {}

  private async gh(args: string[]): Promise<string> {
    try {
      return await runChecked(this.runner, { command: 'gh', args, cwd: this.cwd });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('GitHub CLI (gh) was not found on PATH. Install it from https://cli.github.com');
      }
      throw error;
    }
  }

  private async json<T>(args: string[]): Promise<T> {
    return JSON.parse(await this.gh(args)) as T;
  }

  /** Verifies that a token is in the environment or that `gh` is logged in. */
  async checkAuth(env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; detail: string }> {
    const variable = ['GH_TOKEN', 'GITHUB_TOKEN'].find((name) => env[name]);
    if (variable) return { ok: true, detail: `token from ${variable}` };
    try {
      await this.gh(['auth', 'status']);
      return { ok: true, detail: 'gh auth' };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }

  /** Resolves a repository (or the one the working directory belongs to). */
  async repoInfo(repo?: string): Promise<RepoInfo> {
    const raw = await this.json<{ nameWithOwner: string; defaultBranchRef?: { name?: string } }>([
      'repo',
      'view',
      ...(repo ? [repo] : []),
      '--json',
      'nameWithOwner,defaultBranchRef',
    ]);
    return { repo: raw.nameWithOwner, defaultBranch: raw.defaultBranchRef?.name ?? 'main' };
  }

  async listIssues(repo: string, query: IssueQuery): Promise<Issue[]> {
    const raw = await this.json<RawIssue[]>([
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      String(query.limit),
      ...query.labels.flatMap((label) => ['--label', label]),
      ...(query.assignee ? ['--assignee', query.assignee] : []),
      '--json',
      'number,title,body,author,labels,url',
    ]);
    return raw.map(toIssue);
  }

  async getIssue(repo: string, number: number): Promise<Issue> {
    return toIssue(
      await this.json<RawIssue>([
        'issue',
        'view',
        String(number),
        '--repo',
        repo,
        '--json',
        'number,title,body,author,labels,url',
      ]),
    );
  }

  async listPullRequests(repo: string, limit: number, query: PullRequestQuery = {}): Promise<PullRequest[]> {
    const raw = await this.json<RawPullRequest[]>([
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      String(limit),
      ...(query.author ? ['--author', query.author] : []),
      ...(query.labels ?? []).flatMap((label) => ['--label', label]),
      ...(query.base ? ['--base', query.base] : []),
      '--json',
      PR_LIST_FIELDS,
    ]);
    return raw.map(toPullRequest);
  }

  /** Unresolved thread counts for several PRs, batched into GraphQL requests of up to 50 PRs each. */
  async unresolvedThreadCounts(repo: string, numbers: number[]): Promise<Map<number, number>> {
    const counts = new Map<number, number>();
    const [owner = '', name = ''] = repo.split('/');
    const batches: number[][] = [];
    for (let i = 0; i < numbers.length; i += THREAD_COUNT_BATCH_SIZE) {
      batches.push(numbers.slice(i, i + THREAD_COUNT_BATCH_SIZE));
    }
    const results = await Promise.all(
      batches.map(async (batch) => {
        const fields = batch
          .map((number) => `pr${number}: pullRequest(number:${number}){reviewThreads(first:100){nodes{isResolved}}}`)
          .join(' ');
        const raw = await this.graphql<RawThreadCounts>(
          `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`,
          { owner, name },
        );
        return { batch, raw };
      }),
    );
    for (const { batch, raw } of results) {
      for (const number of batch) {
        const nodes = raw.data?.repository?.[`pr${number}`]?.reviewThreads?.nodes;
        if (nodes) counts.set(number, nodes.filter((thread) => thread.isResolved === false).length);
      }
    }
    return counts;
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestDetail> {
    const [owner = '', name = ''] = repo.split('/');
    const [raw, threads] = await Promise.all([
      this.json<RawPullRequest>([
        'pr',
        'view',
        String(number),
        '--repo',
        repo,
        '--json',
        `${PR_LIST_FIELDS},body,comments,headRepository,headRepositoryOwner,maintainerCanModify`,
      ]),
      this.unresolvedThreads(owner, name, number),
    ]);
    const headRepo =
      raw.isCrossRepository && raw.headRepository?.name && raw.headRepositoryOwner?.login
        ? `${raw.headRepositoryOwner.login}/${raw.headRepository.name}`
        : undefined;
    const toComment = (comment: { author?: RawActor | null; body?: string }): Comment => ({
      author: login(comment.author),
      body: comment.body ?? '',
    });
    const reviewThreads: ReviewThread[] = threads.map((thread) => ({
      id: thread.id ?? '',
      path: thread.path ?? '',
      line: thread.line ?? undefined,
      comments: (thread.comments?.nodes ?? []).map(toComment),
    }));
    return {
      ...toPullRequest(raw),
      headRepo,
      maintainerCanModify: raw.maintainerCanModify ?? false,
      body: raw.body ?? '',
      checks: (raw.statusCheckRollup ?? []).map(toCheckInfo),
      reviews: (raw.latestReviews ?? []).map((review) => ({
        ...toComment(review),
        state: review.state ?? '',
      })),
      comments: (raw.comments ?? []).map(toComment),
      threads: reviewThreads,
    };
  }

  private graphql<T>(query: string, variables: Record<string, string | number | undefined>): Promise<T> {
    return this.json<T>([
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      ...Object.entries(variables).flatMap(([key, value]) =>
        value === undefined ? [] : [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`],
      ),
    ]);
  }

  /** Every unresolved review thread of a PR with all of its comments, following pagination. */
  private async unresolvedThreads(owner: string, name: string, number: number): Promise<RawThread[]> {
    const unresolved: RawThread[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.graphql<RawThreads>(THREADS_QUERY, { owner, name, number, cursor });
      const connection = page.data?.repository?.pullRequest?.reviewThreads;
      unresolved.push(...(connection?.nodes ?? []).filter((thread) => !thread.isResolved));
      cursor = connection?.pageInfo?.hasNextPage ? (connection.pageInfo.endCursor ?? undefined) : undefined;
    } while (cursor !== undefined);

    for (const thread of unresolved) {
      const comments = [...(thread.comments?.nodes ?? [])];
      let pageInfo = thread.comments?.pageInfo;
      while (thread.id !== undefined && pageInfo?.hasNextPage && pageInfo.endCursor) {
        const page = await this.graphql<RawThreadCommentsPage>(THREAD_COMMENTS_QUERY, {
          id: thread.id,
          cursor: pageInfo.endCursor,
        });
        comments.push(...(page.data?.node?.comments?.nodes ?? []));
        pageInfo = page.data?.node?.comments?.pageInfo;
      }
      thread.comments = { nodes: comments };
    }
    return unresolved;
  }

  async resolveReviewThread(threadId: string): Promise<void> {
    const raw = await this.graphql<{
      data?: { resolveReviewThread?: { thread?: { isResolved?: boolean } | null } | null };
      errors?: { message: string }[];
    }>(RESOLVE_THREAD_MUTATION, { id: threadId });
    if (raw.errors?.length) throw new Error(raw.errors.map((error) => error.message).join('; '));
    if (raw.data?.resolveReviewThread?.thread?.isResolved !== true) {
      throw new Error(`GitHub did not confirm that thread ${threadId} is resolved`);
    }
  }

  async findPullRequestForBranch(repo: string, branch: string): Promise<string | undefined> {
    const raw = await this.json<{ url: string }[]>([
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      branch,
      '--state',
      'open',
      '--json',
      'url',
    ]);
    return raw[0]?.url;
  }

  async createPullRequest(repo: string, pr: NewPullRequest): Promise<string> {
    const output = await this.gh([
      'pr',
      'create',
      '--repo',
      repo,
      '--head',
      pr.head,
      '--base',
      pr.base,
      '--title',
      pr.title,
      '--body',
      pr.body,
      ...(pr.draft ? ['--draft'] : []),
    ]);
    return output.split(/\r?\n/).at(-1) ?? output;
  }
}
