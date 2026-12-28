# __NAME__ (`__ID__`): definition of done

The Tool definition of done. Tick every box before deleting the `.draft` marker: while `.draft`
exists, `pnpm tools:build` does not publish the tool and the catalogue keeps its
`registry/planned.json` entry.

## Scaffold leftovers

- [ ] `tool.json` `summary`, `kind`, `risk`, `provides`, `limits` and `wizard` describe this tool.
- [ ] The example `__ACTION_PREFIX__.ping` action is replaced (or kept on purpose) in `src/index.ts` and `tool.json`.
- [ ] `api` providers: `API_BASE`, the auth scheme, `egress` hosts and `signupUrl` are the vendor's real ones.
- [ ] Each provider's `pricing` holds the most one call may cost, `billing` says what it is paid with (`money`, `credits`
      of a plan, or `none`), and `tagline` is one line of 36 to 44 characters, verb first.
- [ ] `NOTICE` names code, pictures and lists taken from others by hand (the build adds the bundled packages).

## Tool definition of done

1. [ ] `tools/__ID__/tool.json` validates; one provider is `recommended`; `signupUrl` is set for every `api` provider.
2. [ ] Each provider implements `check` and the tool's capability; every network call goes through `ctx.fetch`
       (egress-checked) and reports `ctx.usage`.
3. [ ] Actions are declared with correct effects; `spend` and `outbound` actions respect budgets and the gate.
4. [ ] Tool tables have `workspace_id`, forced RLS and the standard policy; otherwise core
       refuses to install the tool.
5. [ ] Panels are declared for every place where the tool shows something.
6. [ ] Each provider answers in plain words when the service refuses the key (401), says "too many requests" (429, with
       `Retry-After`), cannot be reached, or sends something that cannot be read. No message repeats the key.
7. [ ] `pnpm tools:build` publishes `registry/packages/__ID__-0.1.0.tgz`; the entry leaves `registry/planned.json`;
       `STARTER_SETS` and `TOOL_REASONS` are updated if the row says so.
8. [ ] `docs/tools/__ID__.md`: what it does, the recommended option and why, how to get the key, limits, risks.

## Publish

- [ ] `rm tools/__ID__/.draft`, then `pnpm tools:build` and `pnpm --filter @ztr/tool-__ID__ typecheck`.
- [ ] The pull request says what the tool does and how you used it.
