# zed-github-actions

<!--[![Zed Extension][zed-extension-badge]][zed-extension-url]-->
[![License][license-badge]][license-url]

<!--[zed-extension-badge]: https://img.shields.io/badge/Zed%20Extension-%230951CF?style=flat-square&logo=zedindustries&logoColor=white&labelColor=black-->
<!--[zed-extension-url]: https://zed.dev/extensions/github-actions-->
[license-badge]: https://img.shields.io/badge/License-Apache%202.0-blue?style=flat-square&labelColor=black&color=blue
[license-url]: #license

> [!NOTE]
> This extension is a fork of [neoncitylights/zed-github-actions](https://github.com/neoncitylights/zed-github-actions).
> It runs the current official language server, makes completion, links and local reusable workflows work in Zed, and
> adds syntax highlighting for expressions and `run:` scripts.

GitHub Actions support for Zed, for workflow files in `.github/workflows/` and for `action.yml` files.

## Features

- Diagnostics from the official [GitHub Actions language server](https://github.com/actions/languageservices), such as
  unknown keys, invalid values, and missing required inputs.
- Diagnostics from [actionlint](https://github.com/rhysd/actionlint), if it's installed, such as script injection risks,
  outdated actions, and bugs in `run:` scripts. See [actionlint](#actionlint).
- Completion of keys and values, and of contexts and functions inside `${{ ... }}`.
- Completion of action inputs under `with:`, for example `node-version` for `actions/setup-node`. This needs a
  [GitHub token](#github-token).
- Completion of the inputs of reusable workflows, both remote (`owner/repo/.github/workflows/x.yml@ref`) and local
  (`./.github/workflows/x.yml` or `$/.github/workflows/x.yml`).
- Documentation on hover.
- Ctrl+click on `uses:` opens actions and remote workflows on GitHub, and local workflows in Zed.
- A code action that pins actions and reusable workflows to commit SHAs. See [Pinning actions](#pinning-actions).
- An experimental quick fix that adds the missing required inputs of an action step. Turn it on with
  `"experimentalFeatures": { "missingInputsQuickfix": true }` in the [settings](#settings).
- Readable descriptions of `cron` schedules as inlay hints. Zed shows inlay hints only when
  `"inlay_hints": { "enabled": true }` is set in your Zed settings.
- An outline of the top-level keys, jobs and steps. Steps are listed by their `name:`, or by their first key if `name:`
  isn't one of the first two.
- Buttons that run workflows on GitHub. See [Run buttons](#run-buttons).
- Syntax highlighting of `${{ ... }}` expressions and of `if:` conditions.
- Syntax highlighting of `run:` scripts as bash, PowerShell or Python. The extension uses the step's `shell:`, then the
  job's `defaults.run.shell`, then the runner's default, which is PowerShell on Windows runners and bash elsewhere. It
  doesn't read the workflow's `defaults.run.shell`, and it assumes runners from a matrix aren't Windows. PowerShell
  highlighting needs the [PowerShell extension](https://zed.dev/extensions/powershell).
- Syntax highlighting of the `script:` input of [`actions/github-script`](https://github.com/actions/github-script)
  steps as JavaScript.

## Usage

The extension isn't published, so install it as a dev extension. Clone this repository, run `zed: install dev extension`
from the command palette, and pick the clone. Zed builds the extension with Rust, so you need a Rust toolchain installed
through `rustup`.

### File types

Zed extensions can't match files by directory, so the extension has no file associations of its own. This keeps it from
taking over every YAML file. Map your workflow files to it in your Zed settings (`settings.json`):

```jsonc
{
	"file_types": {
		"GitHub Actions": [
			"**/.github/workflows/*.yml",
			"**/.github/workflows/*.yaml",
			"**/action.yml",
			"**/action.yaml"
		]
	}
}
```

The last two globs are for the metadata files of actions. The language server recognizes them by name and checks them
against the metadata syntax instead of the workflow syntax. Leave them out if your repository uses these file names for
something else.

The [Ansible](https://github.com/kartikvashistha/zed-ansible) and
[Docker Compose](https://github.com/eth0net/zed-docker-compose) extensions use the same approach.

### GitHub token

Without a token, the language server validates workflows and completes keys, but it can't fetch anything from GitHub.
Action inputs, runner labels, environments, secrets and variables come from the GitHub API.

The extension looks for a token in this order:

1. `sessionToken` in the language server settings (see [Settings](#settings))
2. `GITHUB_TOKEN`, then `GH_TOKEN`, in your shell environment
3. `gh auth token`, if the [GitHub CLI](https://cli.github.com) is installed

If you use the GitHub CLI, run `gh auth login` once and restart the language server. The extension then uses the token
of the CLI's active github.com account.

To complete the inputs of public actions, the token only needs read access to public repositories. The server asks for
the `repo` and `workflow` scopes, which add the secrets, variables and environments of private repositories. If you
don't use the GitHub CLI, create a personal access token:

- A [classic token](https://github.com/settings/tokens/new) with no scopes can read public repositories. Add `repo` and
  `workflow` for private repositories.
- A [fine-grained token](https://github.com/settings/personal-access-tokens/new) needs access to "Public repositories",
  or to the repositories you work on with the `Workflows` repository permission.

### actionlint

The extension runs [actionlint](https://github.com/rhysd/actionlint) on workflows if it finds `actionlint` on your
`PATH`. It doesn't install it. See actionlint's
[installation guide](https://github.com/rhysd/actionlint/blob/main/docs/install.md), and restart the language server
afterwards. actionlint checks `run:` scripts only if [ShellCheck](https://www.shellcheck.net) (for bash) or
[pyflakes](https://github.com/PyCQA/pyflakes) (for Python) is installed too.

actionlint reads its [configuration](https://github.com/rhysd/actionlint/blob/main/docs/config.md) from
`.github/actionlint.yaml`. It doesn't check `action.yml` files. Findings that the language server reports at the same
place are left out.

To turn it off:

```jsonc
{
	"lsp": {
		"gh-actions-language-server": {
			"initialization_options": {
				"actionlint": false
			}
		}
	}
}
```

For more security checks, install the [zizmor extension](https://zed.dev/extensions/zizmor), which also supports this
extension's language.

### Pinning actions

A tag such as `v5` can be moved to other code, but a commit SHA can't. To pin an action, put the cursor on its `uses:`
line, open the code actions (`editor: toggle code actions`), and pick "Pin ... to its commit SHA":

```diff
-- uses: actions/checkout@v5
+- uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5
```

To pin several actions at once, select their lines first. Dependabot and Renovate can still update pinned actions, and
update the version in the comment too.

The extension asks the GitHub API for the commit when you pick the code action. This works without a
[GitHub token](#github-token) for public repositories, but GitHub allows fewer requests then. If you set `gitHubApiUrl`,
the extension uses that API instead.

### Run buttons

Workflows with a `workflow_dispatch` trigger get a run button next to it. It offers two tasks, which both need the
[GitHub CLI](https://cli.github.com) and use the version of the workflow that's pushed to the current branch:

- Run this workflow. This fails if the workflow has required inputs without a default.
- Pick a workflow, and enter its inputs.

The extension also marks jobs with the tag `github-actions-job`, but has no task for it. To run jobs locally with
[act](https://nektosact.com), for example, add this to your [Zed tasks](https://zed.dev/docs/tasks) (`tasks.json`):

```jsonc
[
	{
		"label": "act: $ZED_CUSTOM_job",
		"command": "act",
		"args": ["--workflows", "$ZED_FILE", "--job", "$ZED_CUSTOM_job"],
		"tags": ["github-actions-job"]
	}
]
```

## Settings

The language server takes its settings from `lsp.gh-actions-language-server.initialization_options`. The extension sends
these defaults, and each key you set replaces the default for that key:

```jsonc
{
	"lsp": {
		"gh-actions-language-server": {
			"initialization_options": {
				// See "GitHub token" above
				"sessionToken": "",
				// Only sent if the worktree's `origin` remote is on github.com
				"repos": [
					{
						"id": 0,
						"owner": "<owner>",
						"name": "<repo>",
						// `true` for organizations, see "Repository" below
						"organizationOwned": false,
						"workspaceUri": "file:///path/to/worktree/"
					}
				]
			}
		}
	}
}
```

### Repository

The extension runs `git remote get-url origin` in the worktree root to fill in `repos`. If the remote uses an SSH host
alias, such as `git@github-work:owner/repo.git`, it runs `ssh -G` to check that the alias points to github.com. Local
reusable workflows and action input completion need this entry. If git isn't installed or `origin` isn't on github.com,
the extension sends no `repos`, and you can set it yourself. Zed replaces the whole array, so include every field:

```jsonc
{
	"lsp": {
		"gh-actions-language-server": {
			"initialization_options": {
				"repos": [
					{
						"id": 0,
						"owner": "my-org",
						"name": "my-repo",
						"organizationOwned": true,
						// The worktree root as a `file://` URI, with a trailing slash
						"workspaceUri": "file:///home/me/projects/my-repo/"
					}
				]
			}
		}
	}
}
```

If there's a [GitHub token](#github-token), the extension asks the GitHub API whether the owner is an organization and
sets `organizationOwned`. The server then also fetches the organization's secrets and variables.

`workspaceUri` has to match the start of the file URIs that Zed sends to the server. Use the project path that Zed
shows, without resolving symlinks.

## How it works

- The language server is the [`@actions/languageserver`](https://www.npmjs.com/package/@actions/languageserver) npm
  package from [actions/languageservices](https://github.com/actions/languageservices). The extension installs the
  latest version, and keeps using the installed one if it can't reach the npm registry.
- The server is written for VS Code. The extension starts it through a Node script, [`src/proxy.mjs`](src/proxy.mjs),
  that adds the findings of actionlint and the code action for pinning, changes four things, and passes every other
  message through:
  - The server reads local reusable workflows with a custom `actions/readFile` request, which Zed doesn't support. The
    script reads the file from disk and answers the request.
  - On a blank line, the server returns completion edits that reach past the end of the line, and Zed drops them. The
    script shortens the edits to the end of the line.
  - The server's links to `uses: $/...` workflows point into a `$` directory that doesn't exist. The script removes that
    directory from the link.
  - Inside `run:` scripts, the server shows a hover that only lists the available contexts and covers the script. The
    script drops it. Hovers on the `run:` key and on expressions still work.
- YAML parsing uses [zed-industries/tree-sitter-yaml](https://github.com/zed-industries/tree-sitter-yaml).
- Expressions are parsed by [FlyinPancake/tree-sitter-gh-actions-expressions][expressions-fork], a fork of
  [Hdoc1509/tree-sitter-gh-actions-expressions][expressions-upstream]. The fork parses single-character names,
  properties of function results such as `fromJSON(...).name`, and operators in function arguments.

[expressions-fork]: https://github.com/FlyinPancake/tree-sitter-gh-actions-expressions
[expressions-upstream]: https://github.com/Hdoc1509/tree-sitter-gh-actions-expressions

## Development

See [Developing Extensions](https://zed.dev/docs/extensions/developing-extensions) in the Zed docs.

Run `cargo test` for the extension and `node --test tests/*.test.mjs` for the proxy script.

## License

This repository uses code from official Zed extensions, such as [Svelte](https://github.com/zed-extensions/svelte) and
[Astro](https://github.com/zed-extensions/astro), and uses the same license.

Licensed under Apache License, Version 2.0 ([`LICENSE`](LICENSE) or <http://www.apache.org/licenses/LICENSE-2.0>).

### Contribution

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the work by you, as
defined in the Apache-2.0 license, shall be licensed as above, without any additional terms or conditions.
