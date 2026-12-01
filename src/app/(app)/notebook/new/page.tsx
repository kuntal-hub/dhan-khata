"use client";

import { NoteForm } from "@/components/notebook/NoteForm";
import { useNotebookWrite } from "@/components/notebook/common";
import { Fresh, ReadOnlyNotice, useWriteGodown } from "@/components/system/page";

export default function NewDueNotePage() {
  const { godown, readOnly } = useWriteGodown();
  const { canWrite } = useNotebookWrite();
  if (readOnly || !godown) return <ReadOnlyNotice reason={readOnly ?? "noGodown"} />;
  if (!canWrite) return <ReadOnlyNotice reason="viewer" />;
  return (
    <Fresh>
      <NoteForm godown={godown} />
    </Fresh>
  );
}
