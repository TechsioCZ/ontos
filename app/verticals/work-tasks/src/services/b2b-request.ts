import type { Task } from '../../shared/apis/records.ts';

type FiledRequest = Pick<Task, 'storefrontInquiry' | 'title'>;

/** The title and the `IČO:` line by which staff screens recognise a storefront B2B registration and its company. */
const requestTitlePrefix = 'Žádost o B2B účet: ';
const icoLine = /^IČO:(?<ico>.+)$/gmu;

const applicantOf = ({ storefrontInquiry, title }: FiledRequest): string | undefined => {
  if (storefrontInquiry === undefined || !title.startsWith(requestTitlePrefix)) {
    return undefined;
  }
  const ico = [...storefrontInquiry.message.matchAll(icoLine)].at(-1)?.groups?.['ico']?.replaceAll(/\s+/gu, '') ?? '';
  return ico === '' ? undefined : `${storefrontInquiry.email.trim().toLowerCase()} ${ico}`;
};

/** The unresolved B2B request of the same e-mail and IČO; any other combination is a request of its own. */
export const pendingB2bRequest = (tasks: readonly Task[], filed: FiledRequest): Task | undefined => {
  const applicant = applicantOf(filed);
  return applicant === undefined
    ? undefined
    : tasks.find((task) => task.state !== 'DONE' && task.state !== 'CANCELLED' && applicantOf(task) === applicant);
};
