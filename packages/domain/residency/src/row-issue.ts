/** A row-level import problem, reported by 1-based physical line number (CSV header is line 1). */
export interface RowIssue {
  readonly line: number;
  readonly field: string;
  readonly message: string;
}

export const invalidRow = (line: number, field: string, message: string): RowIssue => ({ line, field, message });
