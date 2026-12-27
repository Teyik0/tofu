import { memo } from "react";

import type { LibraryReport } from "../lib/bulk-report";

export const FailureList = memo(function FailureListView({
  failures,
}: Pick<LibraryReport, "failures">) {
  return failures.length === 0 ? null : (
    <ul className="m-0 mt-1.5 max-h-28 list-none overflow-y-auto p-0 text-[12px]">
      {failures.map((failure) => (
        <li className="wrap-anywhere" key={failure.id}>
          <strong>{failure.name}</strong> — {failure.detail}
        </li>
      ))}
    </ul>
  );
});
