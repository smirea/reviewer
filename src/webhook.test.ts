import { createHmac } from "node:crypto"
import { expect, test } from "bun:test"
import { parseWebhook, verifySignature } from "./webhook"

function sign(body: string, secret: string) {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex")
}

test("Webhook signatures must match HMAC-SHA256 over the exact raw payload before any event is accepted", () => {
  const secret = "top-secret"
  const body = JSON.stringify({ action: "opened" })
  const valid = sign(body, secret)

  expect(verifySignature(body, valid, secret)).toBe(true)
  expect(verifySignature(new TextEncoder().encode(body), valid, secret)).toBe(true)
  expect(verifySignature(body + " ", valid, secret)).toBe(false)
  expect(verifySignature(body, valid, "wrong-secret")).toBe(false)
  expect(verifySignature(body, valid.replace("sha256=", "sha1="), secret)).toBe(false)
  expect(verifySignature(body, null, secret)).toBe(false)
  expect(verifySignature(body, valid, "")).toBe(false)
})

test("Only open non-draft PR and human discussion webhooks for allowed accounts enqueue reviews", () => {
  const base = {
    installation: { id: 42, account: { login: "smirea" } },
    repository: { full_name: "smirea/reviewer", owner: { login: "smirea" } },
    sender: { login: "smirea", type: "User" },
  }

  expect(parseWebhook("ping", {})).toEqual({ kind: "ping" })
  expect(parseWebhook("pull_request", { ...base, action: "opened", pull_request: { number: 7, draft: false } }))
    .toEqual({ kind: "review", installationId: 42, repo: "smirea/reviewer", number: 7, account: "smirea" })
  expect(parseWebhook("pull_request", { ...base, action: "opened", pull_request: { number: 7, draft: true } }).kind)
    .toBe("ignore")
  expect(parseWebhook("pull_request", { ...base, action: "closed", pull_request: { number: 7, draft: false } }).kind)
    .toBe("ignore")

  expect(parseWebhook("issue_comment", { ...base, action: "created", issue: { number: 7, state: "open", pull_request: {} } }))
    .toEqual({ kind: "review", installationId: 42, repo: "smirea/reviewer", number: 7, account: "smirea" })
  expect(parseWebhook("issue_comment", { ...base, action: "created", issue: { number: 7, state: "open" } }).kind)
    .toBe("ignore")
  expect(parseWebhook("issue_comment", { ...base, action: "created", sender: { login: "smirea-reviewer[bot]", type: "Bot" }, issue: { number: 7, state: "open", pull_request: {} } }).kind)
    .toBe("ignore")

  expect(parseWebhook("pull_request_review_comment", { ...base, action: "created", pull_request: { number: 7 } }))
    .toEqual({ kind: "review", installationId: 42, repo: "smirea/reviewer", number: 7, account: "smirea" })

  // Unallowed accounts are ignored even though the GitHub App is public to support both smirea and smirea-ai.
  expect(parseWebhook("pull_request", {
    ...base,
    installation: { id: 99, account: { login: "stranger" } },
    repository: { full_name: "stranger/app", owner: { login: "stranger" } },
    action: "opened",
    pull_request: { number: 1, draft: false },
  }).kind).toBe("ignore")

  expect(parseWebhook("installation", {
    action: "created",
    installation: { id: 55, account: { login: "smirea-ai" } },
  })).toEqual({ kind: "sync", installationId: 55, account: "smirea-ai" })
  expect(parseWebhook("installation", {
    action: "created",
    installation: { id: 55, account: { login: "stranger" } },
  }).kind).toBe("ignore")
})
