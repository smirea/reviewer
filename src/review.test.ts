import { expect, test } from "bun:test"
import { discussion, payload, type Message, type Pull } from "./review"

const pr: Pull = {
  number: 1, title: "", body: null, html_url: "https://github.com/me/app/pull/1",
  author_association: "NONE", draft: false, state: "open", head: {sha:"abc"}, changed_files: 1,
}

const message: Message = {
  id: 1, user: {login:"me",type:"User"}, author_association:"COLLABORATOR", body:"@smirea-ai please review",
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
    summary:"review", findings:[finding,{...finding,side:"RIGHT",line:29},{...finding,line:2,body:"misplaced"}],
  },files)
  expect(review.comments.map(c => [c.line,c.side])).toEqual([[4,"LEFT"],[29,"RIGHT"]])
  expect(review.body).toContain("misplaced")
  expect(review.commit_id).toBe("abc")
})
