# Project Manager

Use the Project Manager to keep a list of requests across terminal sessions and working directories. It keeps the outcome, scope, acceptance criteria, evidence, owner and next trigger together. A request for a spec is not permission to build it.

## Enable it

Set this in your **user** `~/.trailcam/agent/config.yml`, then open a new interactive terminal session. A project's settings cannot opt you in.

```yaml
projectManager:
  enabled: true
modelRoles:
  default: anthropic/claude-sonnet-4-6
```

The model above is an example. The coordinator, native helpers and Crew builder inherit `modelRoles.default` from your saved **user** config, not the workspace or the current chat. Override them independently with `modelRoles.project-manager`, `modelRoles.task` and `modelRoles.crew-builder`. An existing user `subagents.model` setting takes precedence for native helpers. If no model is selected, or the selected model is unavailable, the PM does not try another. `/pm status` does not need a model.

Use an exact `provider/model-id` or an alias to a saved role. The PM and native helpers can use a supported `:effort`; they do not send requests to a separate judge for `:auto`. Crew receives `--model-id provider/model-id` for the whole pipeline: builder, fix builder, reviewers and judge. Its broker decides whether that model may run for every role. The PM refuses older Crew versions that only pin the builder. Crew does not verify effort pins. If your default includes one, give `modelRoles.crew-builder` its own model ID without an effort. The PM does not retry a denied or unverified build on a different model.

At most five native helpers (including interview secretaries and PR landing assistants) can be active at once. Design panels and Crew builders are separate.

## Talk to the PM

```text
@pm Draft a spec for offline search. No implementation. Give me the open questions first.
/pm status
/pm open
What has to happen before I can review the draft?
/pm back
```

`@pm` and `/pm <message>` send one text request. `/pm open` routes ordinary text to the coordinator until `/pm back`. Local commands, including `$` and `$$`, stay local. If you ask the main assistant to consult the PM, the reply appears in your terminal; the assistant gets a receipt, not the contents of the queue.

The coordinator does not receive the rest of your chat automatically. The queue is private to this Trailcam profile, not to a single project. Information in it can be sent to the configured models. Keep secrets out of requests and answers.

`/pm status` shows request and step IDs. Use these IDs in the local composer, not in messages addressed to a model:

| Command | Effect |
| --- | --- |
| `/pm priority REQUEST [BEFORE]` | Move a request to the front or before another request. |
| `/pm only REQUEST [REQUEST …]` | Limit new starts to these requests. `/pm all` removes this filter. |
| `/pm hold REQUEST [reason]` | Stop new starts for this request. `/pm resume REQUEST` lifts the hold. |
| `/pm answer REQUEST QUESTION ANSWER` | Record a decision. Its recipient still needs to acknowledge it. |
| `/pm grant REQUEST STEP [STEP …]` | Authorize all the named steps together or none of them. Review the targets and any Crew spec before confirming. |
| `/pm revoke REQUEST STEP [STEP …]` | Withdraw the named unused grants together. |
| `/pm received REQUEST STEP` | Confirm the named recipient actually received the helper report. |
| `/pm verify REQUEST STEP CRITERION REFERENCE SUMMARY` | Record proof you checked for a planned manual step. The criterion must match the exact target and revision. |
| `/pm refresh` | Check the original runs and PRs again. An unknown result is not a restart instruction. |
| `/pm cancel REQUEST REASON` | Record a cancellation, not a successful delivery. |

You can also open the queue in [Kiosk](kiosk.md#project-manager-queue) with **Shift+F4**, then **P**. There you can change priority, holds and focus and answer questions without typing IDs. The other commands stay in the composer.

A hold, cancellation or revocation does not terminate an already running job. Grants do not remove normal tool approvals, supply credentials or override site policy. When a launch needs such an approval, its popup has the line **Why** with the reason the agent gave when it picked the step up. A check that the queue starts by itself has no such line. Crew receives a private copy of the spec you approved, not later edits to the original file.

For a merge, name the destination branch and the owner who will land the PR. The PM tracks the handoff and checks that the approved head actually merged into that branch. It does not merge the PR itself. A changed head requires fresh checks, review and scoped authority.

For other steps with a named owner, such as pushing a branch or checking a live deployment, record what happened, not just that a worker stopped. An unknown outcome stays open until the original run can be verified.

## Results and visibility

The PM can save private specs and reports under `project-manager/drafts/` in the agent directory. A saved draft proves that the draft exists, not that it was approved or shipped. The queue is stored alongside the drafts.

While your terminal session is open, the PM checks tracked runs when their next check is due, even if you haven't typed anything. Closing the terminal stops that session from advancing the queue. On reopening, Trailcam checks recorded events against the original sources before continuing. Enabling the PM does not install a background service.

The work board is optional. If you use `inflight`, set `projectManager.workBoard: true` in the same user config and opt in individual work requests with `/pm work-board REQUEST TICKET`. Append `linear`, `github` or `activity` when an automatic feed already covers the work, so only outstanding questions are added. Use `/pm work-board REQUEST off` to remove the association.
