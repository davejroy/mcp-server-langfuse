/** Removes trailing slashes in linear time; the obvious regex backtracks on long runs of "/". */
export function trimSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}
