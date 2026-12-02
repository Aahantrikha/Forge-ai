# Forge Git merge policy

Forge uses local Git merges to compose verified task dependencies and to build the integration worktree. Merge behavior must match between those two paths, and must not execute arbitrary commands from Git configuration.

## Merge drivers

Before dependency composition and final integration, Forge checks whether Git has any `merge.*.driver` configuration. The check asks Git for matching key names only; it does not read or expose configured command values. If any custom driver is configured, Forge fails closed with a fixed permission error before running a merge.

When there is no configured custom driver, Forge uses repository attributes for merge behavior. Git's built-in text, binary, and union drivers remain available. This keeps dependency worktrees and final integration consistent while preventing `.gitattributes` from selecting a user-configured shell command.

The policy rejects configured custom drivers even if the current changes do not appear to select them. Determining whether arbitrary Git attribute patterns match every file and merge base is not reliable enough for a safe allow decision.

The check runs immediately before each merge, including from the linked integration worktree so its per-worktree Git config is included. A same-user process could still change Git configuration in the short interval between the check and Git starting the merge; hostile concurrent processes running as the signed-in user are outside this control's threat model.

## Dependency context refs

Synthetic commits used to prepare dependent task worktrees are pinned only in the Forge-reserved namespace documented in [git-ref-lifecycle.md](git-ref-lifecycle.md). The timestamp-plus-UUID refs protect commits during worktree creation and are removed with compare-and-swap cleanup or stale-ref recovery.
