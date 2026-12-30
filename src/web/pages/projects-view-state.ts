/**
 * With no projects the empty state holds the one "create" action; a second "New project" button in the header
 * is the same action twice (audit M6). The header button is drawn while loading and once there is a project.
 */
export function showHeaderNewProject(loading: boolean, projectCount: number): boolean {
	return loading || projectCount > 0;
}
