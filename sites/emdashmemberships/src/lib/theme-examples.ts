import membership from "../pages/membership.astro?raw";
import checkout from "../pages/membership/checkout.ts?raw";
import gifts from "../pages/membership/gifts.astro?raw";
import account from "../pages/account.astro?raw";
import article from "../pages/posts/[slug].astro?raw";
import reader from "./reader.ts?raw";
import closedDemo from "../components/ClosedDemo.astro?raw";

// The HTML guide and the Markdown download both show the files the tutorial runs.
export const themeExamples = [
  { path: "src/pages/membership.astro", language: "astro", source: membership },
  { path: "src/pages/membership/checkout.ts", language: "ts", source: checkout },
  { path: "src/pages/membership/gifts.astro", language: "astro", source: gifts },
  { path: "src/pages/account.astro", language: "astro", source: account },
  { path: "src/pages/posts/[slug].astro", language: "astro", source: article },
  { path: "src/lib/reader.ts", language: "ts", source: reader },
  { path: "src/components/ClosedDemo.astro", language: "astro", source: closedDemo },
];
