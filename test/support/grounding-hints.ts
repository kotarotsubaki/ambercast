/** Literal public hint contract shared by the report consumers. */
export const groundingHints = {
  candidateChanged: "The element changed before ambercast could act on it. Running `ambercast run --resolve` again may succeed; it restarts the case from its first step. If it keeps failing, add a check in the prompt for what must be visible before this step.",
  unique: "Several elements on the page have the same role and name, so rewording the prompt alone cannot pick one. Change the steps so that only the intended element is shown, or give the elements different accessible names in the app.",
  kind: "Elements of different kinds match this text. Say which kind you mean (for example button or link) in the prompt, then run `ambercast generate <file>` and `ambercast run --resolve <file>`.",
  zero: "The AI's answer did not match the page. Running `ambercast run --resolve` again may succeed; it restarts the case from its first step. If it keeps failing, check that the page is what this test expects, then quote the text in the prompt and run `ambercast generate <file>`.",
  identify: "ambercast could not identify the element. First check that the page is what this test expects. If it is, amend the prompt: add the step that opens the dialog or menu that holds the element, or quote its text and say what kind of element it is. Then run `ambercast generate <file>` and `ambercast run --resolve <file>`.",
  role: "The element ambercast found is a different kind than the prompt says. First check that the page is what this test expects. Correct the kind in the prompt only if the page is right, then run `ambercast generate <file>` and `ambercast run --resolve <file>`.",
  fallback: "ambercast could not verify the selected element. Check the details of this error. If it repeats, quote the text as the page shows it.",
  resolve: "Run `ambercast run --resolve` to allow AI resolution for grounding misses.",
} as const;
