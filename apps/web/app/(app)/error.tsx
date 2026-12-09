"use client";

import { useEffect } from "react";
import { Button, Empty, ErrorBox } from "@/components/ui";

/**
 * Segment boundary for every authenticated module: a client fault in one page renders here,
 * inside the shell, so the sidebar keeps working and the user can retry or navigate away
 * instead of the whole document being replaced by Next's global error screen.
 */
export default function ModuleError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <Empty title="This module hit an error" action={<Button onClick={() => retry()}>Try again</Button>}>
      <ErrorBox error={error} />
    </Empty>
  );
}
