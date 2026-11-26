// Ambient declaration for react-dom/server, which ships runtime code but no
// type declarations in this tree (no @types/react-dom devDependency). The
// component tests only use renderToStaticMarkup, so the surface here is
// intentionally narrow.
declare module 'react-dom/server' {
  import type { ReactElement } from 'react';
  export function renderToStaticMarkup(element: ReactElement): string;
  export function renderToString(element: ReactElement): string;
}
