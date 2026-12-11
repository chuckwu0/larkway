/**
 * Non-interactive defaults for headless agent subprocesses so package/VCS tools
 * fail fast instead of hanging forever on TTY confirmation prompts (e.g.
 * `npm exec` / `npx` "Ok to proceed? (y)" or `git` credential prompts).
 * Preserves any explicit operator override already present in `env`.
 */
export function applyNonInteractiveDefaults(env: NodeJS.ProcessEnv): void {
  if (env["npm_config_yes"] === undefined) {
    env["npm_config_yes"] = "false";
  }
  if (env["GIT_TERMINAL_PROMPT"] === undefined) {
    env["GIT_TERMINAL_PROMPT"] = "0";
  }
}

/** Common per-bot environment before backend-specific authentication overrides. */
export function buildAgentEnv(
  botGitIdentity?: { name: string; email: string },
  gitlabToken?: string,
  larkCliConfigDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  applyNonInteractiveDefaults(env);

  // Point this bot's lark-cli at its private config dir.
  if (larkCliConfigDir !== undefined) {
    env["LARKSUITE_CLI_CONFIG_DIR"] = larkCliConfigDir;
  }

  if (botGitIdentity) {
    env["GIT_AUTHOR_NAME"] = botGitIdentity.name;
    env["GIT_AUTHOR_EMAIL"] = botGitIdentity.email;
    env["GIT_COMMITTER_NAME"] = botGitIdentity.name;
    env["GIT_COMMITTER_EMAIL"] = botGitIdentity.email;
  }

  if (gitlabToken !== undefined) {
    env["GITLAB_TOKEN"] = gitlabToken;
  }

  return env;
}
