import { Context } from 'effect';

export class SessionSubjectRevision extends Context.Service<SessionSubjectRevision, string>()(
  '@app/shell-super-app/api/auth/external-identity/session-subject-revision/SessionSubjectRevision',
) {}
