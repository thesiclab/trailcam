# Project Manager

Use the Project Manager to keep a list of requests across terminal sessions and working directories. It keeps the outcome, scope, acceptance criteria, evidence, owner and next trigger together. A request for a spec is not permission to build it.

## Enable it

Set this in your **user** `~/.trailcam/agent/config.yml`, then open a new interactive terminal session. A project's settings cannot opt you in.

```yaml
projectManager:
  enabled: true
modelRoles:
  project-manager: openai-codex/gpt-6.3-astra:xhigh
```

The model shown is the coordinator's default. Choose an available model and effort for your account. If the assignment is unavailable, the coordinator reports that instead of substituting your main model. `/pm status` does not need a model.

`modelRoles.task` selects native assistants, including an interview secretary or a PR landing assistant. At most five PM helpers can be active at once. Design panels and Crew builders are separate. To override Crew's own default, set `modelRoles.crew-builder` to an OpenAI Codex model. Only include an effort if the installed `crew build` supports `--effort`. Otherwise the build won't start.

## Talk to the PM

```text
@pm Draft a spec for offline search. No implementation. Give me the open questions first.
/pm status
/pm open
What has to happen before I can review the draft?
/pm back
```

`@pm` and `/pm <message>` send one text request. `/pm open` routes ordinary text to the coordinator until `/pm back`. You can also ask your main assistant to consult the PM. The coordinator does not receive the rest of your chat automatically. The queue is private to this Trailcam profile, not to a single project. Information in it can be sent to the configured models. Keep secrets out of requests and answers.

`/pm status` shows request and step IDs. Use these IDs in the local composer, not in messages addressed to a model:

| Command | Effect |
| --- | --- |
| `/pm priority REQUEST [BEFORE]` | Move a request to the front or before another request. |
| `/pm only REQUEST [REQUEST …]` | Limit new starts to these requests. `/pm all` removes this filter. |
| `/pm hold REQUEST [reason]` | Stop new starts for this request. `/pm resume REQUEST` lifts the hold. |
| `/pm answer REQUEST QUESTION ANSWER` | Record a decision. Its recipient still needs to acknowledge it. |
| `/pm grant REQUEST STEP [STEP …]` | Authorize only the named planned steps. Review their targets first. |
| `/pm revoke REQUEST STEP [STEP …]` | Withdraw unused grants. |
| `/pm received REQUEST STEP` | Confirm the named recipient actually received the helper report. |
| `/pm verify REQUEST STEP CRITERION REFERENCE SUMMARY` | Record proof you checked for a planned manual step. The criterion must match the exact target and revision. |
| `/pm refresh` | Check the original runs and PRs again. An unknown result is not a restart instruction. |
| `/pm cancel REQUEST REASON` | Record a cancellation, not a successful delivery. |

A hold, cancellation or revocation does not terminate an already running job. Grants do not remove normal tool approvals, supply credentials or override site policy. A changed PR head requires fresh checks, review and scoped authority.

For work that needs a named owner, such as pushing a branch or checking a live deployment, the PM tracks the handoff. It does not run arbitrary commands from a plan. Record what happened, not just that a worker stopped. An unknown outcome stays open until the original run can be verified.

## Results and visibility

The PM can save private specs and reports under `project-manager/drafts/` in the agent directory. A saved draft proves that the draft exists, not that it was approved or shipped. The queue is stored alongside the drafts. Closing the terminal stops that session from advancing the queue. On reopening, Trailcam reconciles recorded events against the original sources before continuing. Enabling the PM does not install a background service.

The work board is optional. If you use `inflight`, set `projectManager.workBoard: true` in the same user config and opt in individual work requests with `/pm work-board REQUEST TICKET`. Append `linear`, `github` or `activity` when an automatic feed already covers the work, so only outstanding questions are added. Use `/pm work-board REQUEST off` to remove the association.
