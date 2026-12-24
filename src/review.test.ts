import { expect, test } from "bun:test"
import { reviewers } from "../reviewers"
import { checkOutcome, discussion, hasMultiReview, inferPriorReviewers, isLargePr, needsFreshReview, payload, pickSecondReviewer, reviewerFromTags, steerMessage, type Message, type Pull } from "./review"

const pr: Pull = {
  node_id: "pr", number: 1, title: "", body: null, html_url: "https://github.com/me/app/pull/1",
  author_association: "NONE", draft: false, state: "open", head: { sha: "abc" }, changed_files: 1,
}

const message: Message = {
  node_id: "mention", id: 1, user: { login: "me", type: "User" }, author_association: "COLLABORATOR", body: "@smirea-ai please review",
}

const verdicts = { scope: "Only what was asked." }

test("Only owners, members and collaborators can enroll a PR by opening it or mentioning either account or the app", () => {
  for (const role of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    expect(discussion({ ...pr, author_association: role }, [], [], [], "smirea-reviewer").eligible).toBe(true)
    for (const body of ["@smirea?", "Thanks @SMIREA-AI", "@smirea-reviewer check this", "@smirea-reviewer[bot] pls"]) {
      expect(discussion(pr, [], [], [{ ...message, body, author_association: role }], "smirea-reviewer").eligible).toBe(true)
    }
  }
  for (const role of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"]) {
    expect(discussion({ ...pr, author_association: role }, [{ ...message, author_association: role }], [], [], "smirea-reviewer").eligible).toBe(false)
  }
  for (const body of ["@smirea-other", "a@smirea.com", "@smirea-ai2", "@smirea-reviewer2"]) {
    expect(discussion(pr, [{ ...message, body }], [], [], "smirea-reviewer").eligible).toBe(false)
  }
})

test("A push or human follow-up reopens review while our own bot summary, inline comments and other bots cannot loop", () => {
  const before = discussion(pr, [message], [], [], "smirea-reviewer")
  const summary = {
    ...message, id: 2, user: { login: "smirea-reviewer[bot]", type: "Bot" },
    body: `Summary\n<!-- reviewer:${"f".repeat(64)} -->`,
  }
  const inline = { ...summary, id: 3, pull_request_review_id: 2, body: "Finding" }
  const otherBot = { ...message, id: 4, user: { type: "Bot", login: "dependabot[bot]" } }
  const after = discussion(pr, [message, otherBot], [summary], [inline], "smirea-reviewer")
  expect(after.event).toBe(before.event)
  expect(after.receipts.has("f".repeat(64))).toBe(true)
  // Our own bot summary and inline findings stay visible in messages for follow-up context, while other bots do not.
  expect(after.messages.map(m => m.id)).toEqual([1, 2, 3])
  expect(discussion({ ...pr, head: { sha: "def" } }, [message], [], [], "smirea-reviewer").event).not.toBe(before.event)
  expect(discussion(pr, [message], [summary], [inline, { ...message, id: 5, body: "Fixed", in_reply_to_id: 3 }], "smirea-reviewer").event).not.toBe(before.event)
  expect(discussion({ ...pr, draft: true }, [message], [], [], "smirea-reviewer").eligible).toBe(false)
  expect(discussion({ ...pr, state: "closed" }, [message], [], [], "smirea-reviewer").eligible).toBe(false)
})

test("GitHub receives inline comments for changed and context lines on the valid side while misplaced findings stay in the summary", () => {
  const files = [{ filename: "a", status: "modified", patch: "@@ -2,3 +2,2 @@\n context\n-deleted\n-old\n+new\n@@ -30 +29 @@\n-old\n+new" }]
  const finding = { path: "a", line: 4, side: "LEFT", priority: "P1", body: "bug" } as const
  const review = payload("abc", { provider: "test", model: "model" }, "key", {
    verdicts,
    answers: [],
    findings: [
      finding,
      { ...finding, side: "RIGHT", line: 2 },
      { ...finding, side: "RIGHT", line: 29 },
      { ...finding, side: "LEFT", line: 2, body: "wrong side for context" },
      { ...finding, side: "RIGHT", line: 99, body: "outside hunk" },
    ],
  }, files)
  expect(review.comments.map(c => [c.line, c.side])).toEqual([[4, "LEFT"], [2, "RIGHT"], [29, "RIGHT"]])
  expect(review.body).toContain("wrong side for context")
  expect(review.body).toContain("outside hunk")
  expect(review.commit_id).toBe("abc")
})

test("Eyes acknowledge every new human comment and the invitation without reacting to old discussion or Reviewer", () => {
  const old = { ...message, node_id: "old", id: 2, updated_at: "2026-02-01", body: "Older comment" }
  const reply = { ...old, node_id: "reply", id: 3, updated_at: "2026-02-03" }
  const inline = { ...reply, node_id: "inline", id: 4, pull_request_review_id: 10 }
  const start = "2026-02-02"
  expect(discussion(pr, [message, old, reply], [], [inline], "smirea-reviewer").acknowledgements(start)).toEqual(["mention", "reply", "inline"])
  const receipt = {
    ...message, id: 10, user: { login: "smirea-reviewer[bot]", type: "Bot" }, submitted_at: start,
    body: "<!-- reviewer:" + "a".repeat(64) + " -->",
  }
  expect(discussion(pr, [message, old, reply], [receipt], [inline], "smirea-reviewer").acknowledgements(start)).toEqual(["reply"])
})

test("Answers are published only when there is new discussion since the last review", () => {
  const receipt = {
    ...message, id: 10, user: { login: "smirea-reviewer[bot]", type: "Bot" }, submitted_at: "2026-02-02",
    body: "<!-- reviewer:" + "a".repeat(64) + " -->",
  }
  const old = { ...message, id: 2, updated_at: "2026-02-01", body: "Old question?" }
  const fresh = { ...message, id: 3, updated_at: "2026-02-03", body: "New question?" }

  const quiet = discussion(pr, [old], [receipt], [], "smirea-reviewer")
  expect(quiet.hasNewDiscussion).toBe(false)
  const quietPayload = payload("abc", { provider: "test", model: "model" }, "key", {
    verdicts, answers: ["stale answer"], findings: [],
  }, [], quiet.hasNewDiscussion)
  expect(quietPayload.body).not.toContain("stale answer")

  const replied = discussion(pr, [old, fresh], [receipt], [], "smirea-reviewer")
  expect(replied.hasNewDiscussion).toBe(true)
  const repliedPayload = payload("abc", { provider: "test", model: "model" }, "key", {
    verdicts, answers: ["direct answer", "   "], findings: [],
  }, [], replied.hasNewDiscussion)
  expect(repliedPayload.body).toContain("direct answer")
})

test("Prior GitHub review headers recover the locked reviewer model without re-selecting", () => {
  const candidates = Object.values(reviewers)
  expect(inferPriorReviewers([`${reviewers.opus.model} · high\n\n<!-- reviewer:abc -->`], candidates))
    .toEqual([reviewers.opus])
  expect(inferPriorReviewers([`**No new findings** · ${reviewers.opus.model} · high\n\n<!-- reviewer:abc -->`], candidates))
    .toEqual([reviewers.opus])
  expect(inferPriorReviewers([`**1 finding** · ${reviewers.neon.model} · high\n\n<!-- reviewer:abc -->`], candidates))
    .toEqual([reviewers.neon])
  expect(inferPriorReviewers([], candidates)).toBeUndefined()
})

test("Clean reviews approve with the verdict on every point, findings request changes, and non-approving answers comment", () => {
  const approved = payload("abc", { provider: "test", model: "model" }, "key", {
    verdicts, approve: true, answers: [], highLevelFindings: [], findings: [],
  }, [])
  expect(approved.event).toBe("APPROVE")
  expect(approved.body).toBe("model\n\n- **Scope:** Only what was asked.\n\n<!-- reviewer:key -->")

  const comment = payload("abc", { provider: "test", model: "model" }, "key", {
    verdicts, approve: false, answers: ["Clarified."], highLevelFindings: [], findings: [],
  }, [])
  expect(comment.event).toBe("COMMENT")
  expect(comment.body).toContain("Clarified.")

  const review = payload(
    "abc",
    { provider: "test", model: "model" },
    "key",
    {
      verdicts,
      approve: true,
      answers: [],
      highLevelFindings: [{ priority: "P1", body: "Reuse existing sync client instead of adding a parallel one." }],
      findings: [],
    },
    [],
    true,
    [{ url: "https://github.com/user-attachments/assets/123", caption: "Settings [mobile]" }],
  )
  expect(review.event).toBe("REQUEST_CHANGES")
  expect(review.comments).toEqual([])
  expect(review.body).toStartWith("**1 finding** · model\n\n**[P1]** Reuse existing sync client instead of adding a parallel one.")
  expect(review.body).toContain("**Settings [mobile]**\n![Settings [mobile\\]](https://github.com/user-attachments/assets/123)")
})

test("Mid-review steer messages carry only changed commits and new or edited human comments", () => {
  const existing: Message = { ...message, id: 1, body: "Initial note" }
  expect(steerMessage({ sha: "aaa1111", human: [existing] }, { sha: "aaa1111", human: [existing] }, "/wt", "/pkt.md"))
    .toBeUndefined()

  const commitOnly = steerMessage({ sha: "aaa1111", human: [existing] }, { sha: "bbb2222", human: [existing] }, "/wt", "/pkt.md")!
  expect(commitOnly).toContain("bbb2222")
  expect(commitOnly).not.toContain("Initial note")

  const reply: Message = { ...message, id: 2, body: "Fixed in latest push", path: "src/app.ts", line: 12 }
  const both = steerMessage(
    { sha: "aaa1111", human: [existing] },
    { sha: "bbb2222", human: [existing, reply] },
    "/wt",
    "/pkt.md",
  )!
  expect(both).toContain("bbb2222")
  expect(both).toContain("src/app.ts:12")
  expect(both).toContain("Fixed in latest push")
  expect(both).not.toContain("Initial note")
})

test("Reviewer check run conclusions map approve to success and findings or open comments to action_required", () => {
  const reviewer = { provider: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } }
  expect(checkOutcome("APPROVE", 0, reviewer).conclusion).toBe("success")
  expect(checkOutcome("REQUEST_CHANGES", 2, reviewer)).toMatchObject({
    conclusion: "action_required",
    title: "2 findings · claude-opus-5-5 · high",
  })
  expect(checkOutcome("COMMENT", 0, reviewer).conclusion).toBe("action_required")
})

test("Commit tags pick a reviewer from the other model family only when every commit agrees on the author's family", () => {
  const pick = (...subjects: string[]) => reviewerFromTags(subjects.map(message => ({ sha: "a", commit: { message } })))
  expect(pick("feat: a (by antigravity/gemini-4-neon)", "fix: b (by antigravity/gemini-4-neon)\n\nBody")).toBe("opus")
  expect(pick("feat: a (by claude-code/claude-opus-5-5)", "fix: b (by codex/gpt-6-3-astra)")).toBe("neon")
  expect(pick("feat: a (by antigravity/gemini-4-neon)", "Merge branch 'master' into x")).toBe("opus")
  expect(pick("feat: a (by antigravity/gemini-4-neon)", "fix: b (by claude-code/claude-opus-5-5)")).toBeUndefined()
  expect(pick("feat: a (by antigravity/gemini-4-neon)", "fix: untagged")).toBeUndefined()
  expect(pick()).toBeUndefined()
})

test("A PR is large at 500 changed source lines or 20 source files, without counting fixtures, assets, docs or lockfiles", () => {
  const file = (filename: string, changes: number) => ({ filename, status: "modified", changes })
  expect(isLargePr([file("src/a.ts", 300), file("app/B.swift", 200)])).toBe(true)
  expect(isLargePr([file("src/a.ts", 499)])).toBe(false)
  expect(isLargePr([
    file("src/a.ts", 100), file("test/fixtures/big.ts", 9000), file("src/env.generated.ts", 9000),
    file("bun.lock", 9000), file("docs/plan.md", 9000), file("assets/map.svg", 9000),
  ])).toBe(false)
  expect(isLargePr(Array.from({ length: 19 }, (_, i) => file(`src/${i}.ts`, 0)))).toBe(false)
  expect(isLargePr(Array.from({ length: 20 }, (_, i) => file(`src/${i}.ts`, 0)))).toBe(true)
})

test("The second reviewer comes from a family that neither leads the review nor wrote the PR", () => {
  const second = (lead: "opus" | "neon", tag: string) =>
    pickSecondReviewer(reviewers[lead], [{ sha: "a", commit: { message: `feat: a (by ${tag})` } }]).model
  expect(second("opus", "antigravity/gemini-4-neon")).toStartWith("gpt")
  expect(second("neon", "claude-code/claude-opus-5-6")).toStartWith("gpt")
  expect(second("neon", "codex/gpt-6-3-astra")).toStartWith("claude")
})

test("A large PR gets exactly one fresh review, when the fixes for its first multi-review are about to be approved", () => {
  const clean = { verdicts, approve: true, answers: [], highLevelFindings: [], findings: [], secondReviewed: true }
  const found = { ...clean, highLevelFindings: [{ priority: "P1" as const, body: "bug" }] }
  const large = [{ filename: "src/a.ts", status: "modified", changes: 500 }]
  const multi = (review: typeof clean | typeof found) =>
    payload("abc", reviewers.neon, "key", review, [], true, [], reviewers.opus).body
  const solo = payload("abc", reviewers.neon, "key", found, []).body

  expect(needsFreshReview(clean, large, [multi(found)])).toBe(true)
  expect(needsFreshReview(clean, large, [multi(found), solo])).toBe(true)
  expect(needsFreshReview(found, large, [multi(found)])).toBe(false)
  expect(needsFreshReview({ ...clean, approve: false }, large, [multi(found)])).toBe(false)
  expect(needsFreshReview(clean, [{ ...large[0]!, changes: 10 }], [multi(found)])).toBe(false)
  expect(needsFreshReview(clean, large, [])).toBe(false)
  expect(needsFreshReview(clean, large, [multi(clean)])).toBe(false)
  expect(needsFreshReview(clean, large, [multi(found), multi(found)])).toBe(false)
  expect(needsFreshReview(clean, large, [multi(found), multi(clean)])).toBe(false)
})

test("A review counts as a multi-review, and keeps its lead, only when the second reviewer's findings arrived", () => {
  const review = {
    verdicts, answers: [], highLevelFindings: [],
    findings: [{ path: "a", line: 1, side: "RIGHT", priority: "P1", body: "bug", foundBy: "second" }] as const,
  }
  const body = (secondReviewed: boolean, findings = [...review.findings]) =>
    payload("abc", reviewers.neon, "key", { ...review, findings, secondReviewed }, [], true, [], reviewers.opus).body
  expect(hasMultiReview([body(true)])).toBe(true)
  expect(hasMultiReview([body(false)])).toBe(false)
  expect(body(true)).toContain(`found by ${reviewers.opus.model}`)
  expect(body(false)).not.toContain("found by")
  for (const header of [body(true), body(true, []), body(false, [])]) {
    expect(inferPriorReviewers([header], Object.values(reviewers))).toEqual([reviewers.neon])
  }
})
