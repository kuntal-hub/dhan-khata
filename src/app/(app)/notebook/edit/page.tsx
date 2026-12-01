"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { Loading } from "@/components/lists/common";
import { NoteForm } from "@/components/notebook/NoteForm";
import { useNotebookWrite } from "@/components/notebook/common";
import {
  Fresh,
  PageSuspense,
  ReadOnlyNotice,
  useParam,
  useWriteGodown,
} from "@/components/system/page";
import { dueNoteRow } from "@/client/queries/notebook";

function EditDueNote() {
  const id = useParam("id");
  const { godown, readOnly } = useWriteGodown();
  const { canWrite } = useNotebookWrite();
  const row = useLiveQuery(
    async () => (godown && id ? dueNoteRow(godown._id, id) : null),
    [godown?._id, id],
  );
  if (readOnly || !godown) return <ReadOnlyNotice reason={readOnly ?? "noGodown"} />;
  if (!canWrite) return <ReadOnlyNotice reason="viewer" />;
  if (row === undefined) return <Loading />;
  if (row === null) return <ReadOnlyNotice reason="notFound" />;
  // The row stays live: payments pulled from another phone update the "already paid" check.
  return (
    <Fresh>
      <NoteForm key={row.note._id} godown={godown} existing={row} />
    </Fresh>
  );
}

export default function EditDueNotePage() {
  return (
    <PageSuspense>
      <EditDueNote />
    </PageSuspense>
  );
}
