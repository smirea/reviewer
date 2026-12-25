import { expect, test } from "bun:test"
import { selector } from "../reviewers"
import { findPickerThread } from "./t3"

test("A retry reuses a picker only after its delegated work has finished", () => {
  const picker = {
    threadId: "picker", title: "repo #94", providerInstanceId: selector.provider,
    model: selector.model, waitingForInput: false, status: "completed",
  }
  for (const id of [picker.threadId, undefined]) {
    expect(findPickerThread([{ ...picker, status: "running" }], picker.title, id)).toBeUndefined()
    expect(findPickerThread([{ ...picker, status: "waiting", pendingBackgroundTasks: [{}] }], picker.title, id)).toBeUndefined()
    expect(findPickerThread([{ ...picker, pendingBackgroundTasks: [{}] }], picker.title, id)).toBeUndefined()
    expect(findPickerThread([picker], picker.title, id)).toEqual(picker)
  }
})
