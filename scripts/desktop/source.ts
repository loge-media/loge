/**
 * Where the pages say their source is. On GitHub the commit of the repository that builds, so a fork names its own.
 * Elsewhere only a commit that a remote branch has and nothing is changed on, and only when origin is Loge's repository:
 * everybody else sets VITE_LOGE_SOURCE. Empty: the repository without a commit.
 */
export function sourceAddress(env: NodeJS.ProcessEnv, git: (...args: string[]) => string): string {
  if (env.VITE_LOGE_SOURCE) return env.VITE_LOGE_SOURCE;
  try {
    if (git("status", "--porcelain")) return "";
    const commit = git("rev-parse", "HEAD");
    if (env.GITHUB_ACTIONS && env.GITHUB_REPOSITORY)
      return `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/tree/${commit}`;
    const ours = /github\.com[/:]loge-media\/loge(\.git)?$/.test(git("remote", "get-url", "origin"));
    return ours && git("branch", "-r", "--contains", commit) ? `https://github.com/loge-media/loge/tree/${commit}` : "";
  } catch {
    return "";
  }
}
