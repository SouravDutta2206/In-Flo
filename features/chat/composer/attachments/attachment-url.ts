export interface AttachmentScope {
  threadId?: string
  draftId?: string
}

export function rawAttachmentUrl(fileId: string, scope?: AttachmentScope): string {
  const query = new URLSearchParams({ raw: "1" })
  if (scope?.threadId) query.set("threadId", scope.threadId)
  else if (scope?.draftId) query.set("draftId", scope.draftId)
  return `/api/files/${encodeURIComponent(fileId)}?${query}`
}
