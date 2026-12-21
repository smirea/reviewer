import { expect, test } from "bun:test"
import { discussion, payload, type Message, type Pull } from "./review"

const pr: Pull = {
  node_id: "pr", number: 1, title: "", body: null, html_url: "https://github.com/me/app/pull/1",
  author_association: "NONE", draft: false, state: "open", head: {sha:"abc"}, changed_files: 1,
}

const message: Message = {
  node_id: "mention", id: 1, user: {login:"me",type:"User"}, author_association:"COLLABORATOR", body:"@smirea-ai please review",
}

test("Only owners, members and collaborators can enroll a PR by opening it or mentioning either account", () => {
  for (const role of ["OWNER","MEMBER","COLLABORATOR"]) {
    expect(discussion({...pr,author_association:role},[],[],[]).eligible).toBe(true)
    for (const body of ["@smirea?", "Thanks @SMIREA-AI"]) {
      expect(discussion(pr,[],[],[{...message,body,author_association:role}]).eligible).toBe(true)
    }
  }
  for (const role of ["CONTRIBUTOR","FIRST_TIME_CONTRIBUTOR","NONE"]) {
    expect(discussion({...pr,author_association:role},[{...message,author_association:role}],[],[]).eligible).toBe(false)
  }
  for (const body of ["@smirea-other", "a@smirea.com", "@smirea-ai2"]) {
    expect(discussion(pr,[{...message,body}],[],[]).eligible).toBe(false)
  }
})

test("A push or human follow-up reopens review while our own summary, inline comments and bot replies cannot loop", () => {
  const before = discussion(pr,[message],[],[])
  const summary = {...message,id:2,user:{login:"smirea-ai",type:"User"},body:`Summary\n<!-- reviewer:${"f".repeat(64)} -->`}
  const inline = {...summary,id:3,pull_request_review_id:2,body:"Finding"}
  const bot = {...message,id:4,user:{type:"Bot",login:"bot"}}
  const after = discussion(pr,[message,bot],[summary],[inline])
  expect(after.event).toBe(before.event)
  expect(after.receipts.has("f".repeat(64))).toBe(true)
  expect(discussion({...pr,head:{sha:"def"}},[message],[],[]).event).not.toBe(before.event)
  expect(discussion(pr,[message],[summary],[inline,{...message,id:5,body:"Fixed",in_reply_to_id:3}]).event).not.toBe(before.event)
  expect(discussion({...pr,draft:true},[message],[],[]).eligible).toBe(false)
  expect(discussion({...pr,state:"closed"},[message],[],[]).eligible).toBe(false)
})

test("GitHub receives only changed lines on the correct side across hunks and the summary retains misplaced findings", () => {
  const files = [{filename:"a", status:"modified",patch:"@@ -2,3 +2,2 @@\n context\n-deleted\n-old\n+new\n@@ -30 +29 @@\n-old\n+new"}]
  const finding = {path:"a",line:4,side:"LEFT",priority:"P1",body:"bug"} as const
  const review = payload("abc",{provider:"test",model:"model"},"key",{
    answers:[], findings:[finding,{...finding,side:"RIGHT",line:29},{...finding,line:2,body:"misplaced"}],
  },files,[])
  expect(review.comments.map(c => [c.line,c.side])).toEqual([[4,"LEFT"],[29,"RIGHT"]])
  expect(review.body).toContain("misplaced")
  expect(review.commit_id).toBe("abc")
})

test("Eyes acknowledge every new human comment and the invitation without reacting to old discussion or Reviewer", () => {
  const old = {...message, node_id:"old", id:2, updated_at:"2026-02-01", body:"Older comment"}
  const reply = {...old, node_id:"reply", id:3, updated_at:"2026-02-03"}
  const inline = {...reply,node_id:"inline",id:4,pull_request_review_id:10}
  const start = "2026-02-02"
  expect(discussion(pr,[message,old,reply],[],[inline]).acknowledgements(start)).toEqual(["mention","reply","inline"])
  const receipt = {...message, id:10, user:{login:"smirea-ai",type:"User"},submitted_at:start,
    body:"<!-- reviewer:"+"a".repeat(64)+" -->"}
  expect(discussion(pr,[message,old,reply],[receipt],[inline]).acknowledgements(start)).toEqual(["reply"])
})

test("A review cannot publish a work report or an answer to an old comment", () => {
  const report = "internal notes"
  const review = {
    summary: report,
    findings: [],
    answers: [{commentId: 1, body: "old answer"}, {commentId: 2, body: "new answer"}],
  }
  const result = payload("abc", {provider:"test",model:"model"}, "key", review, [], [2])
  expect(result.body).not.toContain(report)
  expect(result.body).not.toContain("old answer")
  expect(result.body).toContain("new answer")
})
