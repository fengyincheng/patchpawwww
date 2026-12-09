import type { ReviewPayload } from '../tasks/review/result.ts';

export const SCM_KINDS = ['github', 'gitlab'] as const;
export type ScmKind = typeof SCM_KINDS[number];

export interface ScmConnection {
  id: string;
  kind: ScmKind;
  instanceUrl: string;
  credentialRef: string | null;
  webhookMode: 'secret' | 'signing';
  webhookSecretRef: string | null;
  botUserId: string | null;
  botLogin: string | null;
  projectIds: string[];
  enabled: boolean;
  revision?: number;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryRef {
  id?: string;
  connectionId: string;
  kind: ScmKind;
  remoteProjectId: string;
  pathWithNamespace: string;
  webUrl: string;
  cloneUrl: string;
  storageKey: string;
}

export interface ChangeRequestRef {
  repository: RepositoryRef;
  number: number;
  webUrl: string;
}

export interface ChangeRequestSnapshot {
  schemaVersion: 1;
  kind: ScmKind;
  repository: RepositoryRef;
  changeRequest: ChangeRequestRef;
  source: { projectId: string; pathWithNamespace: string; ref: string; sha: string; cloneUrl?: string };
  target: { projectId: string; pathWithNamespace: string; ref: string; sha: string };
  diffBaseSha: string | null;
  state: string;
  title: string;
  body: string;
  author: { id: string | null; login: string };
  receivedAt: string;
  sourceEventId?: string;
}

export type WorkspaceHeadFetch =
  | { kind: 'origin' }
  | { kind: 'remote'; url: string };

export interface WorkspaceFetchPlan {
  head: WorkspaceHeadFetch;
}

export interface InboundScmComment {
  platform: ScmKind;
  connectionId: string;
  projectId: string;
  storageKey: string;
  repositoryPath: string;
  changeRequestNumber: number;
  remoteId: number;
  authorId: string;
  authorLogin: string;
  body: string;
  url: string;
  createdAt?: string;
  sourceEventId: string;
}

export interface ActorAuthorization {
  platform: ScmKind;
  actorId: string;
  checkedAt: string;
  accessLevel: number | null;
  source: string;
  canExecute: boolean;
  canApprove: boolean;
}

export type CiState = 'pending' | 'green' | 'red' | 'unknown';

export interface ScmCiItem {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
  pipelineId?: string;
  jobId?: string;
  sha?: string;
  allowFailure?: boolean;
  log?: string;
  logErrorStatus?: number | null;
}

export interface ScmCiState {
  sha: string;
  state: CiState;
  items: ScmCiItem[];
  evidence: { projectId?: string; pipelineId?: string; source?: string; targetSha?: string }[];
}

export interface ScmDeliveryReceipt {
  id: number;
  htmlUrl: string;
  commitId?: string;
  publishedAt: string;
  reused: boolean;
  remoteAdopted?: boolean;
}

export type ScmIssueState = 'open' | 'closed';
export type ScmIssueStateReason = 'completed' | 'not_planned' | 'duplicate' | 'reopened';
export type ScmIssueLinkMode = 'closes' | 'related';

export interface PatchPawIssueMarker {
  prNumber: number;
  repo: string;
  linkMode: ScmIssueLinkMode;
  fingerprint: string;
}

export interface ScmIssueLabel {
  name: string;
  color?: string;
  description?: string | null;
}

export interface ScmIssueComment {
  id: number;
  author: string;
  authorId: string;
  body: string;
  url: string;
  createdAt?: string;
}

export interface ScmIssue {
  number: number;
  title: string;
  body: string;
  state: ScmIssueState;
  stateReason?: ScmIssueStateReason | null;
  labels: string[];
  url: string;
  author: { id: string | null; login: string };
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string | null;
  commentsCount?: number;
}

export interface ScmIssueDetail extends ScmIssue {
  comments: ScmIssueComment[];
}

export interface ScmLinkedIssue extends ScmIssue {
  marker: PatchPawIssueMarker;
}

export interface ScmListIssuesOptions {
  state?: 'open' | 'closed' | 'all';
  labels?: string[];
  limit?: number;
}

export interface ScmCreateIssueInput {
  title: string;
  body: string;
  labels?: string[];
}

export interface ScmUpdateIssueInput {
  title?: string;
  body?: string;
  labels?: string[];
  addLabels?: string[];
  state?: ScmIssueState;
  stateReason?: ScmIssueStateReason;
}

export interface ScmCloseIssueInput {
  comment?: string;
  reason?: 'completed' | 'not_planned' | 'duplicate';
}

export interface ScmLinkIssuesResult {
  updated: boolean;
  linkedIssueNumbers: number[];
}

export interface ScmListLinkedIssuesOptions {
  linkMode?: ScmIssueLinkMode;
  state?: 'open' | 'closed' | 'all';
}

export interface ScmCloseUnmergedIssuesOptions {
  comment?: string;
  reason?: 'not_planned' | 'completed';
}

export type ScmIssueErrorCode =
  | 'permission_denied'
  | 'not_found'
  | 'validation_failed'
  | 'rate_limited'
  | 'remote_error';

export interface ScmCloseLinkedIssuesResult {
  ok: boolean;
  closed: number[];
  errors: Array<{
    issueNumber?: number;
    code: ScmIssueErrorCode;
    message: string;
    status?: number;
    missingPermission?: string;
  }>;
}

export class ScmIssueError extends Error {
  constructor(
    readonly code: ScmIssueErrorCode,
    message: string,
    readonly status?: number,
    readonly missingPermission?: string,
  ) {
    super(message);
    this.name = 'ScmIssueError';
  }
}

export function isScmIssueError(error: unknown): error is ScmIssueError {
  return error instanceof ScmIssueError;
}

export interface ScmIssueAdapter {
  listIssues(projectId: string, options?: ScmListIssuesOptions): Promise<ScmIssue[]>;
  getIssue(projectId: string, issueNumber: number, options?: { includeComments?: boolean }): Promise<ScmIssueDetail>;
  listLabels(projectId: string): Promise<ScmIssueLabel[]>;
  createIssue(projectId: string, input: ScmCreateIssueInput): Promise<ScmIssue>;
  commentIssue(projectId: string, issueNumber: number, body: string): Promise<ScmIssueComment>;
  updateIssue(projectId: string, issueNumber: number, input: ScmUpdateIssueInput): Promise<ScmIssue>;
  closeIssue(projectId: string, issueNumber: number, input?: ScmCloseIssueInput): Promise<ScmIssue>;
  linkIssuesToChangeRequest(projectId: string, changeRequestNumber: number, issueNumbers: number[]): Promise<ScmLinkIssuesResult>;
  listLinkedIssues(projectId: string, changeRequestNumber: number, options?: ScmListLinkedIssuesOptions): Promise<ScmLinkedIssue[]>;
  closeUnmergedChangeRequestIssues(projectId: string, changeRequestNumber: number, options?: ScmCloseUnmergedIssuesOptions): Promise<ScmCloseLinkedIssuesResult>;
}

export interface ScmAdapter {
  readonly kind: ScmKind;
  readonly connection: ScmConnection;
  readonly botLogin: string;
  readonly botUserId?: string;
  readonly issues?: ScmIssueAdapter;
  readChangeRequest(projectId: string, number: number, options?: { allowClosed?: boolean }): Promise<ChangeRequestSnapshot>;
  workspaceFetchPlan(changeRequest: ChangeRequestSnapshot): WorkspaceFetchPlan;
  verifyInboundComment(comment: InboundScmComment): Promise<ActorAuthorization>;
  listComments(projectId: string, number: number): Promise<Array<{ id: number; author: string; authorId: string; body: string; url: string; createdAt?: string; system?: boolean }>>;
  publishComment(projectId: string, number: number, body: string, markers: string[]): Promise<ScmDeliveryReceipt>;
  publishReview(projectId: string, number: number, headSha: string, review: ReviewPayload, mentions: string[], marker: string, runId: string): Promise<ScmDeliveryReceipt>;
  readCI(projectId: string, number: number, sha: string): Promise<ScmCiState>;
  failureEvidence(projectId: string, ci: ScmCiState): Promise<unknown>;
  installationGitToken?(): Promise<string>;
}

export interface ScmInboundReader {
  verifyInboundComment(comment: InboundScmComment): Promise<ActorAuthorization>;
}
