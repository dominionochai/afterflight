/**
 * Every Jira Cloud route this app calls, with the OAuth scopes Atlassian's OpenAPI spec says each needs.
 *
 * Source: the spec, read through the Forge MCP tool `get-api-required-scopes` on 2026-12-11, one lookup per route and
 * method. The test in test/route-scopes.test.js holds the CODE and the MANIFEST to this table; it cannot check the table
 * against Atlassian, so after a Forge or Jira API change the rows must be looked up again.
 *
 * Paths are normalised: every `${...}` in a template becomes `{}`, and query strings are dropped.
 */
export const CLOUD_ROUTES = {
  '/rest/agile/1.0/board': { GET: ['read:board-scope:jira-software', 'read:project:jira'] },
  '/rest/agile/1.0/board/{}/configuration': { GET: ['read:board-scope.admin:jira-software', 'read:project:jira'] },
  '/rest/agile/1.0/board/{}/quickfilter': { GET: ['read:board-scope.admin:jira-software', 'read:jql:jira'] },
  // The enhanced route. Its predecessor, GET /rest/agile/1.0/board/{boardId}/issue, is marked deprecated and not
  // available to new apps in the spec, which is why Cloud board contents are read here instead.
  '/rest/software/1.0/board/{}/issue': { GET: ['read:board-scope:jira-software', 'read:issue-details:jira'] },
  '/rest/api/3/field': { GET: ['read:jira-work'] },
  '/rest/api/3/filter/search': { GET: ['read:jira-work'] },
  '/rest/api/3/filter/{}': { GET: ['read:jira-work'], PUT: ['write:jira-work'] },
  '/rest/api/3/issuetype': { GET: ['read:jira-work'] },
  '/rest/api/3/jql/parse': { POST: ['read:jira-work'] },
  '/rest/api/3/plans/plan': { GET: ['read:jira-work'] },
  '/rest/api/3/priority/search': { GET: ['manage:jira-configuration'] },
  '/rest/api/3/project/search': { GET: ['read:jira-work'] },
  '/rest/api/3/project/{}/versions': { GET: ['read:jira-work'] },
  '/rest/api/3/project/{}/components': { GET: ['read:jira-work'] },
  '/rest/api/3/search/jql': { GET: ['read:jira-work'] },
  '/rest/api/3/status': { GET: ['read:jira-work'] },
  '/rest/api/3/users/search': { GET: ['read:jira-user'] },
};

/** Routes that appear in the source but are called against Data Center, with the export script's own credentials. They need no Forge scope. */
export const DATA_CENTER_ONLY = {
  '/rest/agile/1.0/board/{}/issue': 'readDcBoardIssues reads this from Data Center. On Cloud the same route is deprecated, so Cloud uses the enhanced one above.',
};

/** Scopes the manifest may declare that no Jira route accounts for. */
export const NON_ROUTE_SCOPES = { 'storage:app': 'Forge KVS, for the audit log.' };
