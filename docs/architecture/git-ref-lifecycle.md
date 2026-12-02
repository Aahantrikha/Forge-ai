# Forge-owned Git ref lifecycle

Forge reserves `refs/forge/` for application-managed refs. Other Forge components and user automation must not create refs under this namespace.

## Dependency context refs

When a task depends on verified outputs from parallel branches, Forge may create a deterministic synthetic Git commit that combines those verified heads. During the short interval before `git worktree add` creates the task branch, the synthetic commit is pinned under:

```text
refs/forge/dependency-contexts/<unix-milliseconds>-<uuid>
```

The timestamp-plus-UUID format is reserved for this purpose. The ref keeps the commit reachable while Forge creates the task worktree. After the worktree branch exists, Forge removes the temporary ref with compare-and-swap against the object ID it created. Resolver and provisioning failures release their own refs as well.

If Forge exits between pinning and cleanup, startup and provisioning cleanup may remove only refs in the reserved format that are older than seven days. Deletion uses the object ID observed during enumeration so a concurrently changed ref is preserved. Fresh refs are left alone while another Forge process may still be provisioning a worktree.

The generated task branch, verification records, and integration history retain the commits needed for normal retry, verification, and integration. A stale context ref is only a recovery pin for the brief provisioning window; it is not a task result or an authorization record.
