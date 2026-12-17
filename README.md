# ch-access-sentry

A countinghouse access module for Sentry. It reads a sentry.io organization's issues through Sentry's MCP server, read
only: the recent unresolved ones, or the ones named by their short ids. The runtime sends the token to Sentry. In a worker, which is how ch-local always
runs modules, this module's code is not given it.

It reads sentry.io organizations in the US region only; an EU-region or self-hosted Sentry is not supported.

Needs countinghouse 9.0.0 or later. An earlier countinghouse refuses to load this module: it doesn't know the list of
the remote server's tools the module declares.

## The actions

`sentryService.recentIssues` takes `{projects, days, notAfter?}`: one to three project slugs, a window of 1 to 30 days
up to now, and an optional time in ms after which no further issue is read (with sentryOrg unset, finding the
organization is the one call made even past that time). It answers the organization's unresolved issues last seen in
the window, most frequent first, at most 10, and says whether Sentry's search gave more than 10 (the rest aren't
read). Sentry counts events over 1, 7, 14 or 30 days: for a window of another length, the order and the event count
cover the next longer of these. Each issue has its short id, its project (one of the projects asked), title, culprit,
level, Sentry's event and user counts, when it was first and last seen, its assignee (a name only: an assignee it
can't show, such as an email, or one it couldn't read, is withheld, and `assigneeWithheld` says so), up to five in-app
stack frames, the commit its latest event's release is named after (only when that release is named by a full
40-character commit sha; otherwise null), and a link built from the organization and the short id. An issue that
couldn't be read is listed under `coverage.notChecked` with the reason. The time an issue was first seen is Sentry's
first time for it over its whole life, so it can be from before the window.

`sentryService.issuesById` takes `{shortIds, notAfter?}`: one to ten Sentry short ids, as Sentry shows them (for
example `PROJECT-1A2`), and the same optional cutoff. It answers each id's issue in the organization, in any project
and any status, in the order asked, with the same fields as `recentIssues` and the issue's status (for example
`unresolved`, `resolved` or `ignored`). Event and user counts are null here: Sentry gives them for an issue's whole
life, not for a window. When Sentry finds no issue for an id with your key, it is listed under `coverage.notChecked`
as "Sentry found no such issue for this key"; an issue that couldn't be read, or wasn't read before the cutoff, is
listed there with the reason. The organization is found and checked as for `recentIssues`, with the same answers when
that fails.

## Settings and token

- `sentryOrg` (optional): the slug of the sentry.io organization to read. The module reads the organization the
  sentryOrg setting names, or the only one your Sentry key can see. Left unset, with a key that sees no organization
  or more than one, it reads nothing, and its answer says what to set. A change to the setting applies to new calls; a
  call already under way, or a task for up to 24 hours, keeps the setting it started with. Unset, each call reads
  again which organizations the key sees.
- The token is a Sentry personal token with only `org:read`, `project:read` and `event:read`, given to the runtime
  as the credential `SENTRY_TOKEN`; the runtime sends it to Sentry.

## What it calls

Three of Sentry's MCP tools, each with a fixed set of arguments: `find_organizations` (the organization check, before
anything else; with sentryOrg unset, sent with no argument, to list the organizations the key sees), `search_issues`
(one search, built from fixed parts in Sentry's syntax) and `get_issue_details` (one per issue,
three at a time; for `issuesById`, one per short id asked, and no search). Any other tool is refused before a call is made.

## Publishing

Releases are published by `.github/workflows/publish.yml` under npm
trusted publishing: a `v<version>` tag on a `main` commit whose
package.json carries that version. No npm token exists anywhere and no 2FA
code is typed for a release. One-time setup on npmjs.com, by the
maintainer: the package is first published by hand, as a placeholder: in an empty
directory, a package.json holding only name, version "0.0.1-placeholder.0"
and description "Placeholder for the first release; not for use. Install a
released version.", then `npm publish --access public --tag placeholder`
(2FA). The one-time placeholder publish uses a throwaway pre-release
version (e.g. 0.0.1-placeholder.0) under a dist-tag other than latest
(e.g. `--tag placeholder`), never the release's version; deprecate it once
the real version is out. Then check `npm dist-tag ls <package>`: if
`latest` names the placeholder, `npm install <package>` installs it until
the real version is published (publishing the real version without
`--tag` moves `latest` to it), so publish the real version before the
package's name is given to anyone. Then **Settings → Trusted publishing → GitHub
Actions** with owner `mchen6`, repository `ch-access-sentry`, workflow
`publish.yml`, environment `npm-release`, allowing `npm publish` as well as
`npm stage publish`;
then **Settings → Publishing access → Require two-factor authentication
and disallow tokens**. A new trusted-publisher configuration must publish
once within two days or it expires. The publish job runs in the
repository's `npm-release` environment and waits there for the
maintainer's approval before it publishes.

## License

Apache-2.0
