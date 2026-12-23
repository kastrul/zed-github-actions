use std::collections::{HashMap, HashSet};
use zed_extension_api::{
	http_client::{HttpMethod, HttpRequest},
	*,
};

const PACKAGE_NAME: &str = "@actions/languageserver";
const BINARY_NAME: &str = "actions-languageserver";
const PROXY_NAME: &str = "proxy.mjs";
const PROXY_SOURCE: &str = include_str!("proxy.mjs");

struct GitHubActionsExtension {
	installed: HashSet<String>,
	/// Repository owner -> whether it's an organization.
	organizations: HashMap<String, bool>,
}

impl GitHubActionsExtension {
	fn binary_path() -> String {
		std::env::current_dir()
			.unwrap()
			.join("node_modules")
			.join(PACKAGE_NAME)
			.join(format!("bin/{BINARY_NAME}"))
			.to_string_lossy()
			.to_string()
	}

	fn install_package_if_needed(
		&mut self,
		id: &LanguageServerId,
		package_name: &str,
	) -> Result<()> {
		use LanguageServerInstallationStatus::*;
		let installed_version = npm_package_installed_version(package_name)?;

		// If package is already installed in this session, then we won't reinstall it
		if installed_version.is_some() && self.installed.contains(package_name) {
			return Ok(());
		}

		set_language_server_installation_status(id, &CheckingForUpdate);

		let latest_version = match npm_package_latest_version(package_name) {
			Ok(version) => version,
			// Offline, or the registry is down: use the installed version, and check
			// again the next time the server starts.
			Err(error) if installed_version.is_some() => {
				println!("Failed to check for a new version of {package_name}: {error}");
				return Ok(());
			}
			Err(error) => return Err(error),
		};

		if installed_version.as_ref() != Some(&latest_version) {
			println!("Installing {package_name}@{latest_version}...");

			set_language_server_installation_status(id, &Downloading);

			if let Err(error) = npm_install_package(package_name, &latest_version) {
				// If installation failed, but we don't want to error but rather reuse existing version
				if installed_version.is_none() {
					Err(error)?;
				}
			}
		} else {
			println!("Found {package_name}@{latest_version} installed");
		}

		self.installed.insert(package_name.into());
		Ok(())
	}

	/// Finds a GitHub token in the user's `sessionToken` setting, `GITHUB_TOKEN`,
	/// `GH_TOKEN`, or `gh auth token`.
	fn session_token(user_options: &serde_json::Value, worktree: &Worktree) -> Option<String> {
		let user_token = user_options["sessionToken"].as_str().map(str::to_owned);
		if let Some(token) = user_token.filter(|token| !token.is_empty()) {
			return Some(token);
		}

		let env = worktree.shell_env();
		let env_token = ["GITHUB_TOKEN", "GH_TOKEN"].iter().find_map(|name| {
			env.iter()
				.find(|(key, value)| key == name && !value.is_empty())
				.map(|(_, value)| value.clone())
		});
		if env_token.is_some() {
			return env_token;
		}

		// Pass the shell environment so `gh` is found on the user's `PATH` and reads
		// its config from the usual place.
		let output = process::Command::new("gh")
			.args(["auth", "token"])
			.envs(env)
			.output()
			.ok()?;
		let token = String::from_utf8(output.stdout).ok()?.trim().to_string();
		(output.status == Some(0) && !token.is_empty()).then_some(token)
	}

	/// Builds the `RepositoryContext` the server needs to look up action inputs,
	/// runner labels, etc. Returns `None` if the origin isn't a GitHub repository.
	fn repo_context(
		&mut self,
		worktree: &Worktree,
		token: Option<&str>,
	) -> Option<serde_json::Value> {
		// Ask git instead of reading `.git/config`: Zed's `file_scan_exclusions` hide
		// `.git` from `read_text_file` by default, and `.git` is a file in git
		// worktrees and submodules.
		let root_path = worktree.root_path();
		let output = process::Command::new("git")
			.args(["-C", &root_path, "remote", "get-url", "origin"])
			.envs(worktree.shell_env())
			.output()
			.ok()?;
		if output.status != Some(0) {
			return None;
		}
		let url = String::from_utf8(output.stdout).ok()?;
		let url = url.trim();
		let (owner, name) = parse_github_remote(url).or_else(|| {
			let (host, path) = split_ssh_remote(url)?;
			if !Self::is_github_ssh_alias(host, worktree) {
				return None;
			}
			parse_repo_path(path)
		})?;

		Some(serde_json::json!({
			"id": 0,
			// The server only uses this to fetch the organization's secrets and
			// variables, which it can't do without a token.
			"organizationOwned": token.is_some_and(|token| self.is_organization(&owner, token)),
			"owner": owner,
			"name": name,
			"workspaceUri": file_uri(&root_path),
		}))
	}

	/// Checks if `host` is an alias of github.com in the user's SSH config, as used to
	/// pick a key per account. `ssh -G` prints the resolved config without connecting.
	fn is_github_ssh_alias(host: &str, worktree: &Worktree) -> bool {
		process::Command::new("ssh")
			.args(["-G", host])
			.envs(worktree.shell_env())
			.output()
			.is_ok_and(|output| {
				output.status == Some(0)
					&& is_github_ssh_config(&String::from_utf8_lossy(&output.stdout))
			})
	}

	/// Asks GitHub whether `owner` is an organization. Returns `false` if the request
	/// fails, and tries again the next time the server starts.
	fn is_organization(&mut self, owner: &str, token: &str) -> bool {
		if let Some(&is_organization) = self.organizations.get(owner) {
			return is_organization;
		}
		let response = HttpRequest::builder()
			.method(HttpMethod::Get)
			.url(format!("https://api.github.com/users/{owner}"))
			.header("Accept", "application/vnd.github+json")
			.header("Authorization", format!("Bearer {token}"))
			.header("User-Agent", "zed-github-actions")
			.build()
			.and_then(|request| request.fetch());
		let is_organization = match response {
			Ok(response) => parse_is_organization(&response.body),
			Err(error) => {
				println!("Failed to look up the repository's owner: {error}");
				None
			}
		};
		if let Some(is_organization) = is_organization {
			self.organizations
				.insert(owner.to_string(), is_organization);
		}
		is_organization.unwrap_or(false)
	}
}

/// Parses `owner` and `name` from a GitHub remote URL in any of these forms:
/// `https://github.com/o/n`, `git@github.com:o/n`, `ssh://git@github.com/o/n`,
/// each with an optional `.git` suffix.
fn parse_github_remote(url: &str) -> Option<(String, String)> {
	let path = [
		"https://github.com/",
		"ssh://git@github.com/",
		"git@github.com:",
	]
	.iter()
	.find_map(|prefix| url.strip_prefix(prefix))?;
	parse_repo_path(path)
}

/// Parses `owner` and `name` from the path of a GitHub remote URL.
fn parse_repo_path(path: &str) -> Option<(String, String)> {
	let path = path.trim_matches('/');
	let (owner, name) = path.strip_suffix(".git").unwrap_or(path).split_once('/')?;
	if owner.is_empty() || name.is_empty() || name.contains('/') {
		return None;
	}
	Some((owner.to_string(), name.to_string()))
}

/// Splits an SSH remote URL (`git@host:o/n` or `ssh://git@host:22/o/n`) into its host
/// and path.
fn split_ssh_remote(url: &str) -> Option<(&str, &str)> {
	let (authority, path) = match url.strip_prefix("ssh://") {
		Some(rest) => rest.split_once('/')?,
		None if url.contains("://") => return None,
		None => url.split_once(':')?,
	};
	let host = authority
		.rsplit_once('@')
		.map_or(authority, |(_, host)| host);
	let host = host.split_once(':').map_or(host, |(host, _)| host);
	// `ssh` would read a leading `-` as an option.
	(!host.is_empty() && !host.starts_with('-')).then_some((host, path))
}

/// Checks if the output of `ssh -G` points to GitHub. `ssh.github.com` is GitHub's
/// host for SSH over the HTTPS port.
fn is_github_ssh_config(config: &str) -> bool {
	config
		.lines()
		.filter_map(|line| line.strip_prefix("hostname "))
		.any(|host| matches!(host.trim(), "github.com" | "ssh.github.com"))
}

/// Reads the type of an account from GitHub's `/users/{username}` response. Returns
/// `None` for other responses, such as errors.
fn parse_is_organization(body: &[u8]) -> Option<bool> {
	let user: serde_json::Value = serde_json::from_slice(body).ok()?;
	Some(user.get("type")?.as_str()? == "Organization")
}

/// Converts a directory path to a `file://` URI with a trailing slash, encoded the
/// same way Zed encodes document URIs, so the server's `startsWith` check matches.
fn file_uri(path: &str) -> String {
	let mut uri = String::from("file://");
	// Windows paths (`C:\foo`) become `file:///C:/foo`.
	let path = if path.starts_with('/') {
		path.to_string()
	} else {
		uri.push('/');
		path.replace('\\', "/")
	};
	for byte in path.trim_end_matches('/').bytes() {
		match byte {
			b'/' => uri.push('/'),
			b'\0'..=b' '
			| b'"'
			| b'#'
			| b'%'
			| b'<'
			| b'>'
			| b'?'
			| b'['
			| b'\\'
			| b']'
			| b'`'
			| b'{'
			| b'}'
			| 0x7f.. => uri.push_str(&format!("%{byte:02X}")),
			_ => uri.push(byte as char),
		}
	}
	uri.push('/');
	uri
}

impl Extension for GitHubActionsExtension {
	fn new() -> Self {
		Self {
			installed: HashSet::new(),
			organizations: HashMap::new(),
		}
	}

	fn language_server_command(
		&mut self,
		language_server_id: &LanguageServerId,
		worktree: &Worktree,
	) -> Result<Command> {
		self.install_package_if_needed(language_server_id, PACKAGE_NAME)?;

		// Written on every start so it's updated together with the extension.
		std::fs::write(PROXY_NAME, PROXY_SOURCE)
			.map_err(|error| format!("failed to write {PROXY_NAME}: {error}"))?;
		let proxy_path = std::env::current_dir()
			.unwrap()
			.join(PROXY_NAME)
			.to_string_lossy()
			.to_string();

		Ok(Command {
			command: node_binary_path()?,
			args: vec![proxy_path, Self::binary_path(), "--stdio".to_string()],
			// Zed adds these to the shell environment, so actionlint finds shellcheck and
			// pyflakes on the user's `PATH`.
			env: worktree
				.which("actionlint")
				.map(|path| ("ACTIONLINT_PATH".to_string(), path))
				.into_iter()
				.collect(),
		})
	}

	fn language_server_initialization_options(
		&mut self,
		language_server_id: &LanguageServerId,
		worktree: &Worktree,
	) -> Result<Option<serde_json::Value>> {
		// Zed merges `lsp.gh-actions-language-server.initialization_options` from the
		// user's settings over these, so any key set there takes precedence.
		let user_options =
			settings::LspSettings::for_worktree(language_server_id.as_ref(), worktree)
				.ok()
				.and_then(|settings| settings.initialization_options)
				.unwrap_or_default();
		let token = Self::session_token(&user_options, worktree);
		// With a custom API URL, the token may belong to a GitHub Enterprise Server, so
		// don't send it to github.com.
		let github_token = token
			.as_deref()
			.filter(|_| user_options["gitHubApiUrl"].is_null());
		let repo = self.repo_context(worktree, github_token);
		let mut options = serde_json::json!({ "sessionToken": token.unwrap_or_default() });
		if let Some(repo) = repo {
			options["repos"] = serde_json::json!([repo]);
		}
		Ok(Some(options))
	}
}

register_extension!(GitHubActionsExtension);

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_github_remotes() {
		let expected = Some(("o".to_string(), "n".to_string()));
		for url in [
			"https://github.com/o/n",
			"https://github.com/o/n.git",
			"git@github.com:o/n",
			"git@github.com:o/n.git",
			"ssh://git@github.com/o/n",
			"ssh://git@github.com/o/n.git",
		] {
			assert_eq!(parse_github_remote(url), expected, "{url}");
		}
		assert_eq!(parse_github_remote("https://gitlab.com/o/n.git"), None);
		assert_eq!(parse_github_remote("https://github.com/o"), None);
	}

	#[test]
	fn splits_ssh_remotes() {
		for url in [
			"git@github-work:o/n.git",
			"github-work:o/n.git",
			"ssh://git@github-work/o/n.git",
			"ssh://git@github-work:22/o/n.git",
		] {
			let (host, path) = split_ssh_remote(url).unwrap();
			assert_eq!(host, "github-work", "{url}");
			assert_eq!(
				parse_repo_path(path),
				Some(("o".to_string(), "n".to_string())),
				"{url}"
			);
		}
		for url in ["https://gitlab.com/o/n.git", "/srv/n.git", "git@-F/x:o/n"] {
			assert_eq!(split_ssh_remote(url), None, "{url}");
		}
	}

	#[test]
	fn recognizes_github_ssh_config() {
		assert!(is_github_ssh_config(
			"user git\nhostname github.com\nport 22\n"
		));
		assert!(is_github_ssh_config("hostname ssh.github.com\nport 443\n"));
		assert!(!is_github_ssh_config(
			"host github.com\nhostname gitlab.com\n"
		));
	}

	#[test]
	fn reads_account_type() {
		assert_eq!(
			parse_is_organization(br#"{"login":"o","type":"Organization"}"#),
			Some(true)
		);
		assert_eq!(
			parse_is_organization(br#"{"login":"o","type":"User"}"#),
			Some(false)
		);
		assert_eq!(
			parse_is_organization(br#"{"message":"Bad credentials"}"#),
			None
		);
		assert_eq!(parse_is_organization(b"<html>"), None);
	}

	#[test]
	fn encodes_file_uri() {
		assert_eq!(file_uri("/var/home/me/repo"), "file:///var/home/me/repo/");
		assert_eq!(file_uri("/a b/[x]#ű"), "file:///a%20b/%5Bx%5D%23%C5%B1/");
		assert_eq!(file_uri(r"C:\Users\me"), "file:///C:/Users/me/");
	}
}
