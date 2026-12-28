# VoyCiv

VoyCiv is part of the Cold Email module (`tools/sequencers`) and comes with it: installing Cold Email installs VoyCiv,
and removing Cold Email removes it.

## Per-recipient copy: which path launches use

What the tool works with:

- A VoyCiv campaign holds templates only: `POST /api/v2/campaigns` takes one `subject` and `body`, and
  each follow-up (`POST /api/v2/sequences/{id}/followups`) one `subject` and `body`. The tool knows no
  call that takes a finished message per recipient.
- Prospects (`POST /api/v2/prospects/bulk`) carry per-prospect fields: `custom1` to `custom20`
  (up to 2,000 characters each). Prospects are merged by email.
- The merge tag for a prospect field in campaign and follow-up bodies is one constant in the provider
  (`mergeTag` in `src/provider.ts`: `{CustomN}`). `deactivateIfMissingPlaceholder` stays on, so a wrong
  tag stops the prospect (reported back as `failed` with `MissingPlaceholder`) instead of sending a
  broken email.

Decision: **the pass-through template path.** A launch (`sequence.run@1` `start`) creates a campaign
whose subject and body, and every follow-up's subject and body, are only merge tags for prospect
fields: step `k`'s subject in `custom(2k+1)` and its body in `custom(2k+2)`. Each recipient's frozen,
human-approved copy (core's `campaign_launch_message`, never a template) goes into those fields.
So VoyCiv sends exactly what the person reviewed; a launch holds at most 10 email steps.

- Copy over 2,000 characters in a field is never cut. The provider declares
  `limits: { subjectMax: 2000, bodyMax: 2000 }`; core's review flags such a recipient `too_long`
  for a VoyCiv sender, which blocks the launch until it is fixed or the person is removed. Should
  one still reach the provider, `addProspects` rejects it (`content_too_long`).
- `supportedSteps` is `['email', 'wait']`: a campaign with any other step (WhatsApp, Telegram, a
  call, a LinkedIn task) cannot use VoyCiv as its email sender (`campaigns.senders` says why, and
  `campaigns.launches.submit` refuses it with `invalid_input`). Waits are whole days.
- Campaigns created before launches (the old `voyciv.campaigns.launch` path) keep running as they
  are: their follow-ups thread under the first subject.

## Launching

A launch is a core `campaign_launch` with `{ channel: 'email', via: 'tool', toolId: 'voyciv',
accountIds: [<VoyCiv sender ids>] }` as its email sender. Review it (`campaigns.launches.review`) and
submit it (`campaigns.launches.submit`); a person approves it. The approval itself starts VoyCiv with
the reviewed copy. Nothing reaches VoyCiv without that approval.

`voyciv.campaigns.preview` and `voyciv.campaigns.launch` are deprecated wrappers over review and
submit. They keep their input and output shapes; `limitHash` is now the launch's content hash.

### When the answer to a hand-over is lost

`start` runs inside core's approval. When its answer never arrives, core rolls back and keeps only its marks
(`tool_kv`, `handover:<person>:<launch>`), while VoyCiv may have the people. Then:

- **The same launch approved again** finds its campaign. `start` first takes out whoever is not in the call (it
  pauses a running campaign for that), adds nobody twice, and never adds back somebody who was taken out.
- **A stop** (opt-out, removal, reply, won deal, merge, erasure, paused campaign, cancelled launch) first records the
  campaign and its people from the marks; the usual jobs, retries and Dashboard alerts do the rest. A mark gets
  `stoppedAt` only when VoyCiv confirmed the removal or the pause. Until then core refuses a new launch to these people.
- **`details.handedOver`** on an error of `start` is `false` only when VoyCiv certainly has nobody of the launch.

- **A pause while `start` still runs.** The database ends an approval that waits for more than 60 seconds, but `start`
  goes on, and the launch can be cancelled meanwhile. So every pause first leaves a note (`halted:…`), and `start` reads
  it right before and right after it turns the campaign on: with a note the campaign ends paused and `start` fails. A
  pause during that last step is not confirmed (`busy:…`), so it is repeated.

### The old actions (deprecated since 1.4.0)

`voyciv.campaigns.preview` and `voyciv.campaigns.launch` keep their inputs and outputs and are thin
wrappers over core's launches; they no longer need the campaign's old `delivery = 'sequencer'`.

- `preview` creates a draft launch (the list as target, VoyCiv with `senderIds` as the email sender,
  `dailyCap` as `maxPerDay`), takes out the people past `maxPeople` (reported as
  `auto_send_limit_exhausted`), reviews it and returns the old shape: `limitHash` is the review's
  content hash. The draft is rolled back: it keeps nothing. A caller whose writes need approval (a
  non-operator key or an OAuth client) gets `forbidden` (`preview_needs_operator`) and no approval
  id, because the ticket would be rolled back with the draft; it uses `campaigns.launches.create`
  and `campaigns.launches.review` instead, each of which returns an approval id. `excluded` counts
  each person once (core's first reason) and `total` is `eligible` plus those people.
- `launch` from a person does the same for real, refuses with `conflict` / `preview_changed` when
  the review differs from the preview, and submits the launch (`approve: true` for a person who may
  decide approvals, otherwise core's launch ticket is returned as `approval_required`). Anyone else
  (an agent's key) gets `approval_required` with an approval id; only a person can decide it, and
  deciding it runs the launch as that person. The output's `campaignId` is VoyCiv's campaign row,
  linked to the launch. When VoyCiv's answer is lost, the launch is rolled back with everything else and cannot
  be approved again, so the campaign is paused in VoyCiv at once. `voyciv.sync` makes sure of that (every 2 minutes,
  until VoyCiv has paused it), and until then core launches to none of these people, from any campaign. When the
  process died in the middle, the sync takes over after 15 minutes: before that it could be a launch under way.
- With `autoSendLimitId` it still resumes a campaign launched before launches existed.
- `voyciv.campaigns.add_people` refuses a campaign started by a launch (`launch_needs_new_approval`):
  more people need a new launch and a new approval.
- Every campaign created in VoyCiv gets the hours of VoyCiv's sending rule in ZTR (`tools.sending_rules.get`), Monday
  to Friday, in the rule's time zone, else the workspace's. Nobody set any: 08:00 to 20:00. The tool has no hours of its
  own since 1.4.6.
