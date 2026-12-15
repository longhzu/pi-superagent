// Types for the evidence index guard, declared beside the module so the plain-node checker and the typed
// test suite read one contract. Named .d.mts because the project resolves with NodeNext and the
// implementation is an .mjs.
export interface SumsRecord {
  readonly hash: string;
  readonly name: string;
}

export function parseSumsText(
  text: string,
  label?: string,
): { records: SumsRecord[]; problems: string[] };

export function sumsTextIssues(
  text: string,
  label?: string,
): { records: SumsRecord[]; problems: string[] };

export function sumsFileIssues(
  text: string,
  label: string,
  exists: (name: string) => boolean,
): { records: SumsRecord[]; problems: string[] };
