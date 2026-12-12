const deployablesMidwinterEdits = [
  [
    "Equous III    5.2    1      16     4      6      Hibernation, Tam 38",
    "Equous III*   5.2    1      16     4      6      unknown source",
  ],
  [
    "Alesi's Hibernation quest awards the Equous III deed.",
    "* In the game data, but no quest, recipe or shop hands it out right now. It may not be obtainable (old event rewards, removed shop items or unreleased).",
  ],
  [
    "Trader Stand I       10     5      A Shop of Your Own, Merch 1; 12 listings\nTrader Stand II      12     6      Traderunner, Merch 2; 15 listings",
    "Trader Stand         10     5      A Shop of Your Own, Merch 10; 12 listings",
  ],
  [
    "Store it empty, or its contents drop. Deployable inventories can be accessed from up to 15 tiles away.",
    "Store it empty, or its contents drop.",
  ],
];

export function matchesPreMidwinterDeployables(current: string, bundled: string) {
  const jsonText = (value: string) => JSON.stringify(value).slice(1, -1);
  // Reconstruct the exact previous seed; never replace a customized document.
  let previous = bundled;
  for (const [after, before] of deployablesMidwinterEdits) {
    const text = jsonText(after);
    if (!previous.includes(text)) return false;
    previous = previous.replace(text, jsonText(before));
  }
  return current === previous;
}

export function validateGuide(args: {
  title: string;
  summary: string;
  category: string;
  content: string;
}) {
  if (!args.title.trim() || args.title.length > 255)
    throw new Error("Choose a guide title of at most 255 characters.");
  if (args.summary.length > 1000)
    throw new Error("The summary must be at most 1000 characters.");
  if (args.category.length > 100)
    throw new Error("The category must be at most 100 characters.");
  if (args.content.length > 200000)
    throw new Error(
      "The guide content is too large. Use smaller images or image URLs.",
    );
  const document = JSON.parse(args.content);
  if (document?.type !== "doc" || !Array.isArray(document.content))
    throw new Error("A valid guide document is required.");
  let count = 0;
  const visit = (node: any, depth: number) => {
    if (depth > 40 || ++count > 10000 || !node || typeof node.type !== "string")
      throw new Error("This guide document is too complex.");
    for (const key of ["href", "src"]) {
      const value = node.attrs?.[key];
      if (
        value &&
        !/^(https?:\/\/|\/[^/]|data:image\/(png|jpeg|webp|gif);base64,|mailto:|#)/i.test(
          String(value),
        )
      )
        throw new Error("Use a valid image or link URL.");
    }
    for (const mark of node.marks ?? [])
      if (
        mark.attrs?.href &&
        !/^(https?:\/\/|\/[^/]|mailto:|#)/i.test(String(mark.attrs.href))
      )
        throw new Error("Use a valid link URL.");
    for (const child of node.content ?? []) visit(child, depth + 1);
  };
  visit(document, 0);
  return {
    ...args,
    title: args.title.trim(),
    summary: args.summary.trim(),
    category: args.category.trim(),
  };
}
