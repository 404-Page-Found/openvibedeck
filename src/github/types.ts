export type ReviewState = 'approved' | 'changes_requested' | 'review_required' | 'none';
export type CheckStatus = 'passing' | 'failing' | 'pending' | 'none';

export interface Issue {
  number: number;
  title: string;
  body: string;
  author: string;
  labels: string[];
  url: string;
}

export interface PullRequest {
  number: number;
  title: string;
  author: string;
  labels: string[];
  isDraft: boolean;
  reviewState: ReviewState;
  checkStatus: CheckStatus;
  headRef: string;
  baseRef: string;
  headSha: string;
  url: string;
  /** True when the head branch lives in a fork (cannot be pushed to from the base clone). */
  isFork: boolean;
  /** ISO timestamp of the most recent submitted review, if any. */
  latestReviewAt?: string;
  /** True when GitHub reports the head branch cannot be merged cleanly into the base. */
  hasMergeConflicts: boolean;
  /** Unresolved inline review threads, counted over the first 100 threads; set by `Deck.refresh`. */
  unresolvedThreads?: number;
}

export interface CheckInfo {
  name: string;
  state: Exclude<CheckStatus, 'none'>;
  url?: string;
}

export interface Comment {
  author: string;
  body: string;
}

export interface ReviewThread {
  /** GraphQL node ID, needed to resolve the thread. */
  id: string;
  path: string;
  line?: number;
  comments: Comment[];
}

export interface PullRequestDetail extends PullRequest {
  /** `owner/name` of the head repository when it is a fork that still exists. */
  headRepo?: string;
  /** Whether base-repository maintainers may push to the head branch of a fork. */
  maintainerCanModify?: boolean;
  body: string;
  checks: CheckInfo[];
  /** Latest review per reviewer. */
  reviews: (Comment & { state: string })[];
  /** Conversation comments on the PR. */
  comments: Comment[];
  /** Unresolved inline review threads. */
  threads: ReviewThread[];
}

export interface RepoInfo {
  /** `owner/name` */
  repo: string;
  defaultBranch: string;
}

export interface IssueQuery {
  labels: string[];
  assignee?: string;
  limit: number;
}

/** Criteria GitHub can apply when listing PRs, so matches beyond the list limit are found. */
export interface PullRequestQuery {
  author?: string;
  /** The PR must carry all of these labels. */
  labels?: string[];
  base?: string;
}

export interface NewPullRequest {
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

/** Everything OpenVibeDeck needs from GitHub. Implemented by `GitHub`, faked in tests. */
export interface GitHubApi {
  listIssues(repo: string, query: IssueQuery): Promise<Issue[]>;
  getIssue(repo: string, number: number): Promise<Issue>;
  listPullRequests(repo: string, limit: number, query?: PullRequestQuery): Promise<PullRequest[]>;
  unresolvedThreadCounts(repo: string, numbers: number[]): Promise<Map<number, number>>;
  getPullRequest(repo: string, number: number): Promise<PullRequestDetail>;
  findPullRequestForBranch(repo: string, branch: string): Promise<string | undefined>;
  createPullRequest(repo: string, pr: NewPullRequest): Promise<string>;
  resolveReviewThread(threadId: string): Promise<void>;
}
